import { actorInRun, type ActorContext } from "@cubby/schemas/context";
import { productCreateInput } from "@cubby/schemas/entity-contracts/product";
import { expenseEconomicRoleSchema } from "@cubby/schemas/expense-fields";
import {
  expenseLineBasisSchema,
  expenseLineKindSchema,
} from "@cubby/schemas/expense-line-kind";
import {
  parseEntityId,
  parseShortcodeFor,
  type LedgerPartyId,
  type PurchaseId,
  type PurchaseShortcode,
  type ShopOrderId,
  type VendorId,
  type RunId,
} from "@cubby/schemas/identifiers";
import type { ExtractedPurchaseLine } from "@cubby/schemas/purchase-import";
import type { AppErrorReason } from "@cubby/schemas/values/error-utils";
import { moneyToMinor } from "@cubby/schemas/values/money";
import { sha256Hex } from "@cubby/schemas/values/sha256";
import {
  and,
  between,
  count,
  eq,
  exists,
  inArray,
  isNotNull,
  isNull,
  notInArray,
  notExists,
  sql,
} from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { z } from "zod";

import { updateExpenses } from "~/domains/expense/server/repo/crud";
import { createProductRecord } from "~/domains/product/server/repo/crud";
import {
  bookConnectedOrder,
  prepareProductCandidates,
} from "~/domains/purchase-import/server/operations/import-orders";
import { acceptedOrdersBoundTo } from "~/domains/purchase-money/server/repo/accepted-order-read";
import {
  findPurchaseForShopOrderViaShipment,
  purchaseOwnerMatchesPartySql,
} from "~/domains/purchase-money/server/repo/fulfillment-graph";
import {
  purchaseForOrderAliases,
  retainOrderAliases,
  retainUnclaimedOrderAliases,
} from "~/domains/purchase-money/server/repo/order-aliases";
import { recordShipmentEvidence } from "~/domains/shipment/server/repo/evidence";
import { findErrorCause } from "~/lib/error-diagnostics";
import { householdLocalDate, shiftPlainDate } from "~/lib/household-date";
import type { Database } from "~/server/db";
import { getDb, withTransactionDatabase } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { textArrayParam } from "~/server/db/helpers/query";
import { withMoneyLock } from "~/server/db/money-lock";
import {
  run,
  shopOrder,
  entityExternalId,
  expense,
  financialTransactionAllocation,
  purchase,
  vendor,
  vendorAccount,
} from "~/server/db/schema";
import { AppError } from "~/server/errors/app-error";
import {
  isLockContention,
  isPgDeadlock,
  isTransactionTimeout,
  isTransientConnectionError,
} from "~/server/errors/db-errors";
import { logAuditEntry } from "~/server/generic/audit-log/repo/audit-log";
import { recordChange } from "~/server/generic/changes/repo/change";
import { ensureExternalSources } from "~/server/generic/entity-links/repo/entity-external-ids";
import { resolveOrThrow } from "~/server/generic/shortcode/repo/shortcode-resolver";
import { insertWithShortcode } from "~/server/generic/shortcode/repo/shortcode-utils";

import {
  mapShopOrder,
  shopifyOrderAliases,
  type MappedShopOrder,
} from "../policy/order";
import {
  shopShipmentCaptures,
  shopShipmentLineItems,
} from "../policy/shipments";
import { attachShopParcelItems } from "../repo/shop-parcel-items";
import { loadVariantOwners } from "../repo/variant-owners";
import {
  legacyMailPurchase,
  orderVendor,
  resolveEmailShopPurchase,
} from "./order-relink";

const STATEMENT_LUMP_DAYS_BEFORE = 10;
const STATEMENT_LUMP_DAYS_AFTER = 3;
const statementLumpLine = alias(expense, "shop_lump_line");

/**
 * When a bank/card statement already created a bare 1-line unitemized Purchase
 * for this Vendor, member, and exact total, target it so Shop itemizes in place
 * instead of booking a duplicate Purchase.
 */
async function matchingStatementLumpPurchase(
  db: Database,
  row: Pick<MappedShopOrder["row"], "placedAt" | "total" | "currency">,
  vendorId: VendorId,
  member: LedgerPartyId,
  aliases: NonNullable<MappedShopOrder["candidate"]>["orderAliases"],
) {
  if (!row.placedAt || row.total === null || row.currency !== "USD")
    return null;
  if (await purchaseForOrderAliases(db, aliases)) return null;
  const q = getDb(db);
  const day = householdLocalDate(row.placedAt);
  const liveLines = and(
    eq(statementLumpLine.purchaseId, purchase.id),
    notDeleted(statementLumpLine),
  );
  const matches = await q
    .select({ shortcode: purchase.shortcode })
    .from(purchase)
    .leftJoin(
      vendorAccount,
      and(
        eq(vendorAccount.id, purchase.vendorAccountId),
        notDeleted(vendorAccount),
      ),
    )
    .where(
      and(
        notDeleted(purchase),
        eq(purchase.vendorId, vendorId),
        isNull(purchase.orderId),
        purchaseOwnerMatchesPartySql({
          purchaserOverrideId: purchase.purchaserOverrideId,
          accountPartyId: vendorAccount.ledgerPartyId,
          partyId: sql`${member}::uuid`,
          mode: "allowUnowned",
        }),
        between(
          purchase.date,
          shiftPlainDate(day, -STATEMENT_LUMP_DAYS_BEFORE),
          shiftPlainDate(day, STATEMENT_LUMP_DAYS_AFTER),
        ),
        notExists(
          q
            .select({ id: sql`1` })
            .from(acceptedOrdersBoundTo((id) => eq(id, purchase.id))),
        ),
        exists(
          q
            .select({ id: financialTransactionAllocation.id })
            .from(financialTransactionAllocation)
            .where(
              and(
                eq(financialTransactionAllocation.purchaseId, purchase.id),
                notDeleted(financialTransactionAllocation),
              ),
            ),
        ),
        eq(
          sql`(${q.select({ lines: count() }).from(statementLumpLine).where(liveLines)})`,
          1,
        ),
        exists(
          q
            .select({ id: statementLumpLine.id })
            .from(statementLumpLine)
            .where(
              and(
                liveLines,
                eq(
                  statementLumpLine.lineKind,
                  expenseLineKindSchema.enum.principal,
                ),
                eq(
                  statementLumpLine.lineBasis,
                  expenseLineBasisSchema.enum.allocation,
                ),
                isNull(statementLumpLine.productId),
                eq(
                  statementLumpLine.economicRole,
                  expenseEconomicRoleSchema.enum.vendor,
                ),
                eq(statementLumpLine.future, false),
                eq(statementLumpLine.cost, row.total),
              ),
            ),
        ),
      ),
    )
    .limit(2);
  return matches.length === 1
    ? parseShortcodeFor("purchase", matches[0]!.shortcode)
    : null;
}

const normalizeLineTitle = (value: string) =>
  value.trim().toLowerCase().replace(/\s+/gu, " ");

/**
 * For already-booked Shop Purchases whose checksum did not change, link or
 * deterministically create Products for any principal lines left without a
 * Product (for example, lines previously held by over-broad fuzzy matches).
 */
async function healUnlinkedShopLines(
  tx: Database,
  actor: ActorContext,
  vendorId: VendorId,
  purchaseId: PurchaseId,
  candidate: NonNullable<MappedShopOrder["candidate"]>,
) {
  const q = getDb(tx);
  const principalExpenses = await q
    .select({
      id: expense.id,
      shortcode: expense.shortcode,
      name: expense.name,
      productId: expense.productId,
      cost: expense.cost,
    })
    .from(expense)
    .where(
      and(
        notDeleted(expense),
        eq(expense.purchaseId, purchaseId),
        eq(expense.lineKind, expenseLineKindSchema.enum.principal),
      ),
    );
  if (!principalExpenses.some((row) => !row.productId)) return;
  const indexedLines = candidate.lines.filter(
    (line) => line.lineKind === "principal",
  );
  if (!indexedLines.length) return;

  const paired: Array<{
    expenseRow: (typeof principalExpenses)[number];
    line: (typeof indexedLines)[number];
  }> = [];

  // Require both a known cost and a strictly unique 1-to-1 `(normalizedTitle, minorCost)` match.
  const remainingExpenses = principalExpenses.filter(
    (row) => row.cost !== null,
  );
  const remainingLines = indexedLines.filter((entry) => entry.amount !== null);
  if (remainingExpenses.length && remainingLines.length) {
    const expenseGroups = new Map<
      string,
      (typeof principalExpenses)[number][]
    >();
    for (const row of remainingExpenses) {
      const key = `${normalizeLineTitle(row.name)}\u0000${row.cost}`;
      const bucket = expenseGroups.get(key);
      if (bucket) bucket.push(row);
      else expenseGroups.set(key, [row]);
    }
    const lineGroups = new Map<string, (typeof indexedLines)[number][]>();
    for (const entry of remainingLines) {
      const key = `${normalizeLineTitle(entry.title)}\u0000${moneyToMinor(entry.amount!)}`;
      const bucket = lineGroups.get(key);
      if (bucket) bucket.push(entry);
      else lineGroups.set(key, [entry]);
    }
    for (const [key, expBucket] of expenseGroups) {
      const lineBucket = lineGroups.get(key);
      if (
        expBucket.length === 1 &&
        lineBucket?.length === 1 &&
        !expBucket[0]!.productId &&
        lineBucket[0]!.sku
      ) {
        paired.push({
          expenseRow: expBucket[0]!,
          line: lineBucket[0]!,
        });
      }
    }
  }
  if (!paired.length) return;

  const owners = await loadVariantOwners(
    tx,
    paired.map(({ line }) => line.sku!),
  );
  const candidatesByLine = await prepareProductCandidates(
    tx,
    vendorId,
    paired.map(({ line }) => line),
  );
  let createdSource = false;
  const productLinks: Parameters<typeof updateExpenses>[1][number][] = [];
  for (const { expenseRow, line } of paired) {
    if (!line.sku) continue;
    const owner = owners.get(line.sku);
    if (owner === null) continue;
    const candidates = candidatesByLine.get(line) ?? [];
    const exact = candidates.filter((hit) => hit.exactIdentifierMatch);
    const strong = candidates.filter(
      (hit) => hit.exactNameMatch || Boolean(hit.matchReason),
    );
    if (
      exact.length > 1 ||
      (owner && exact.some((hit) => hit.productId !== owner.shortcode))
    )
      continue;
    let productCode = owner
      ? parseShortcodeFor("product", owner.shortcode)
      : exact.length === 1
        ? parseShortcodeFor("product", exact[0]!.productId)
        : null;
    if (!productCode) {
      if (strong.length > 0) continue;
      const created = await createProductRecord(
        tx,
        {
          ...productCreateInput.parse({
            name: line.title,
            ...(line.productUrl ? { url: line.productUrl } : {}),
          }),
          categoryId: null,
          growsPlantId: null,
          ingredientId: null,
        },
        actor,
      );
      if (!createdSource) {
        await ensureExternalSources(tx, ["shopify"]);
        createdSource = true;
      }
      await q.insert(entityExternalId).values({
        entityId: created.entityId,
        entityKind: "product",
        source: "shopify",
        kind: "item_number",
        externalId: line.sku,
        url: line.productUrl ?? null,
        isPrimary: true,
      });
      productCode = parseShortcodeFor("product", created.output.id);
      owners.set(line.sku, {
        id: created.entityId,
        shortcode: created.output.id,
        name: line.title,
      });
    }
    productLinks.push({
      id: parseShortcodeFor("expense", expenseRow.shortcode),
      data: { productId: productCode, productQuantity: line.quantity },
    });
  }
  await updateExpenses(tx, productLinks, actor);
}

/**
 * The ShopOrder's own provenance: a create entry for a new order, and an
 * update entry when a sync moves its status, delivery status or linked
 * Purchase (named by shortcode).
 */
async function auditShopOrderIntake(
  tx: Database,
  actor: ActorContext,
  previous:
    | Pick<
        typeof shopOrder.$inferSelect,
        "status" | "deliveryStatus" | "linkedPurchaseId"
      >
    | undefined,
  shopOrderId: ShopOrderId,
) {
  const q = getDb(tx);
  const [current] = await q
    .select({
      status: shopOrder.status,
      deliveryStatus: shopOrder.deliveryStatus,
      linkedPurchaseId: shopOrder.linkedPurchaseId,
    })
    .from(shopOrder)
    .where(eq(shopOrder.id, shopOrderId))
    .limit(1);
  if (!current) return;
  if (!previous) {
    await logAuditEntry(tx, actor, {
      entityKind: "shopOrder",
      entityId: shopOrderId,
      action: "create",
    });
    return;
  }
  const changes: Record<string, { from: unknown; to: unknown }> = {};
  if (previous.status !== current.status)
    changes.status = { from: previous.status, to: current.status };
  if (previous.deliveryStatus !== current.deliveryStatus)
    changes.deliveryStatus = {
      from: previous.deliveryStatus,
      to: current.deliveryStatus,
    };
  if (previous.linkedPurchaseId !== current.linkedPurchaseId) {
    const ids = [previous.linkedPurchaseId, current.linkedPurchaseId].flatMap(
      (id) => (id ? [parseEntityId("purchase", id)] : []),
    );
    const codes = new Map<string, string>(
      (
        await q
          .select({ id: purchase.id, shortcode: purchase.shortcode })
          .from(purchase)
          .where(inArray(purchase.id, ids))
      ).map((row) => [row.id, row.shortcode]),
    );
    const code = (id: string | null) => (id ? (codes.get(id) ?? id) : null);
    changes.linkedPurchaseId = {
      from: code(previous.linkedPurchaseId),
      to: code(current.linkedPurchaseId),
    };
  }
  if (!Object.keys(changes).length) return;
  await logAuditEntry(tx, actor, {
    entityKind: "shopOrder",
    entityId: shopOrderId,
    action: "update",
    changes,
  });
}

export async function countLinkedShopPurchases(
  db: Database,
  member: LedgerPartyId,
  windowOrderIds: string[],
) {
  if (!windowOrderIds.length) return 0;
  const [linkedRow] = await getDb(db)
    .select({
      count: sql<number>`count(DISTINCT ${shopOrder.linkedPurchaseId})::int`,
    })
    .from(shopOrder)
    .innerJoin(
      purchase,
      and(eq(purchase.id, shopOrder.linkedPurchaseId), notDeleted(purchase)),
    )
    .where(
      and(
        eq(shopOrder.ledgerPartyId, member),
        sql`${shopOrder.shopOrderId} = ANY(${textArrayParam(windowOrderIds)})`,
        notDeleted(shopOrder),
      ),
    );
  return Number(linkedRow?.count ?? 0);
}

async function liveShopTarget(
  db: Database,
  previous:
    | Pick<
        typeof shopOrder.$inferSelect,
        "linkedPurchaseId" | "financialChecksum"
      >
    | undefined,
  vendorId: VendorId,
  member: LedgerPartyId,
) {
  if (!previous?.linkedPurchaseId || previous.financialChecksum) return null;
  const id = previous.linkedPurchaseId;
  const [target] = await getDb(db)
    .select({ code: purchase.shortcode })
    .from(purchase)
    .leftJoin(
      vendorAccount,
      and(
        eq(vendorAccount.id, purchase.vendorAccountId),
        notDeleted(vendorAccount),
      ),
    )
    .where(
      and(
        eq(purchase.id, id),
        notDeleted(purchase),
        eq(purchase.vendorId, vendorId),
        purchaseOwnerMatchesPartySql({
          purchaserOverrideId: purchase.purchaserOverrideId,
          accountPartyId: vendorAccount.ledgerPartyId,
          partyId: sql`${member}::uuid`,
          mode: "requireKnownOwner",
        }),
      ),
    );
  return target ? parseShortcodeFor("purchase", target.code) : null;
}

async function assertActiveShopRun(
  tx: Database,
  actor: ActorContext,
  ledgerPartyId: LedgerPartyId,
  runId: RunId,
) {
  const [active] = await getDb(tx)
    .select({ id: run.id })
    .from(run)
    .where(
      and(
        eq(run.id, runId),
        eq(run.actorUserId, actor.userId),
        eq(run.ledgerPartyId, ledgerPartyId),
        eq(run.purpose, "shop_sync"),
        eq(run.status, "running"),
        notDeleted(run),
        isNull(run.retiredAt),
      ),
    )
    .for("share");
  if (!active)
    throw new Error(
      "This Shop sync Run does not own the order or is no longer running.",
    );
}

async function prepareShopReplay(
  tx: Database,
  actor: ActorContext,
  ledgerPartyId: LedgerPartyId,
  runId: RunId,
  row: MappedShopOrder["row"],
) {
  const q = getDb(tx);
  const [prior] = await q
    .select({
      order: {
        id: shopOrder.id,
        shortcode: shopOrder.shortcode,
        status: shopOrder.status,
        deliveryStatus: shopOrder.deliveryStatus,
        vendorId: shopOrder.vendorId,
        linkedPurchaseId: shopOrder.linkedPurchaseId,
        financialChecksum: shopOrder.financialChecksum,
      },
      livePurchaseId: purchase.id,
    })
    .from(shopOrder)
    .leftJoin(
      purchase,
      and(eq(purchase.id, shopOrder.linkedPurchaseId), notDeleted(purchase)),
    )
    .where(
      and(
        notDeleted(shopOrder),
        eq(shopOrder.shopOrderId, row.shopOrderId),
        eq(shopOrder.ledgerPartyId, ledgerPartyId),
      ),
    );
  const previous = prior?.order;
  if (previous?.linkedPurchaseId && !prior?.livePurchaseId) {
    // Keep the broken link visible in Work. A source refresh cannot undo
    // deletion, reassign aliases or book the order a second time.
    await assertActiveShopRun(tx, actor, ledgerPartyId, runId);
    const lastSyncedAt = new Date();
    const shortcode = parseShortcodeFor("shopOrder", previous.shortcode);
    await q
      .update(shopOrder)
      .set({
        ...row,
        // A changed total has not been reconciled. A later restore must
        // take the full booking path even if the next payload is identical.
        financialChecksum:
          previous.financialChecksum === row.financialChecksum
            ? row.financialChecksum
            : null,
        lastSyncedAt,
      })
      .where(eq(shopOrder.id, previous.id));
    // Detached parcels still receive scans without assigning items or a purchase.
    for (const capture of shopShipmentCaptures(
      row.rawPayload,
      lastSyncedAt,
      shortcode,
    )) {
      await withTransactionDatabase(tx, (sp) =>
        recordShipmentEvidence(
          sp,
          { ...capture, purchaseId: null },
          actorInRun(actor, runId),
        ),
      ).catch((error) => {
        if (!isRecoverableShopOrderRefusal(error)) throw error;
      });
    }
    await auditShopOrderIntake(
      tx,
      actorInRun(actor, runId),
      previous,
      previous.id,
    );
    await recordChange(tx, { kind: "source", categories: ["shopOrder"] });
    return { sourceOnly: true, id: previous.id, shortcode } as const;
  }
  return { sourceOnly: false, previous } as const;
}

export function intakeShopOrder(
  db: Database,
  actor: ActorContext,
  ledgerPartyId: LedgerPartyId,
  runId: RunId,
  mapped: MappedShopOrder,
  matchedVendorId?: VendorId,
) {
  if (actor.runId && actor.runId !== runId)
    throw new Error("The Shop sync Run differs from the calling Run.");
  return withMoneyLock(db, async (tx) => {
    const q = getDb(tx);
    const { row, candidate } = mapped;
    const replay = await prepareShopReplay(
      tx,
      actor,
      ledgerPartyId,
      runId,
      row,
    );
    if (replay.sourceOnly) return { purchaseId: null };
    const { previous } = replay;
    const vendorId = await orderVendor(tx, row, { actor, matchedVendorId });
    const linkedPurchaseId =
      (row.source === "email"
        ? await resolveEmailShopPurchase(tx, row, vendorId, ledgerPartyId)
        : null) ??
      previous?.linkedPurchaseId ??
      (previous
        ? await findPurchaseForShopOrderViaShipment(tx, {
            id: previous.id,
            ledgerPartyId,
            vendorId,
          })
        : null);
    const values = {
      ...row,
      ledgerPartyId,
      vendorId,
      linkedPurchaseId,
      lastSyncedAt: new Date(),
    };
    const saved = previous
      ? (
          await q
            .update(shopOrder)
            .set(values)
            .where(eq(shopOrder.id, previous.id))
            .returning()
        )[0]!
      : await insertWithShortcode(tx, "shopOrder", values);
    let shipmentPurchaseId = saved.linkedPurchaseId;
    const checksum = row.financialChecksum;
    if (candidate && checksum && vendorId) {
      if (
        previous?.financialChecksum === checksum &&
        previous.linkedPurchaseId
      ) {
        await retainOrderAliases(
          tx,
          previous.linkedPurchaseId,
          candidate.orderAliases,
        );
        await healUnlinkedShopLines(
          tx,
          actorInRun(actor, runId),
          vendorId,
          previous.linkedPurchaseId,
          candidate,
        );
      } else {
        const [seller] = await q
          .select({ shortcode: vendor.shortcode })
          .from(vendor)
          .where(and(notDeleted(vendor), eq(vendor.id, vendorId)));
        if (!seller) throw new Error("Shop seller is no longer available.");
        // A priced upgrade can arrive after deletion removed the order aliases.
        // Keep the existing target subject to the normal booking conflict checks.
        const existingTarget = await liveShopTarget(
          tx,
          previous,
          vendorId,
          ledgerPartyId,
        );
        const legacyMatch =
          existingTarget ||
          candidate.orderId ||
          (await purchaseForOrderAliases(tx, candidate.orderAliases))
            ? null
            : await legacyMailPurchase(tx, row, vendorId, ledgerPartyId);
        const matchedOrderId =
          candidate.orderId ?? legacyMatch?.orderId ?? null;
        const targetPurchaseId =
          existingTarget ??
          (matchedOrderId
            ? null
            : await matchingStatementLumpPurchase(
                tx,
                row,
                vendorId,
                ledgerPartyId,
                candidate.orderAliases,
              ));
        const effectiveCandidate = matchedOrderId
          ? { ...candidate, orderId: matchedOrderId }
          : candidate;
        const id = saved.shortcode;
        // S4: live-data target hints (vendor, legacyMatch orderId, statement lump
        // targetPurchaseId) enter the prepare RunOperation payload fingerprint.
        // Fold them into both stableOrderId and itemOperationId so re-intake
        // after a prior `conflict` in the same Run gets a fresh operation id
        // when live hints drift instead of throwing RUN_OPERATION_REPLAY_CONFLICT.
        const bookingHintDigest = (
          await sha256Hex(
            JSON.stringify([
              checksum,
              seller.shortcode,
              matchedOrderId ?? null,
              targetPurchaseId ?? null,
            ]),
          )
        ).slice(0, 16);
        const code = await bookConnectedOrder(tx, actor, runId, {
          stableOrderId: `${id}:${bookingHintDigest}`,
          itemOperationId: `${id}:${checksum}:${bookingHintDigest}`,
          vendorId: parseShortcodeFor("vendor", seller.shortcode),
          ...(targetPurchaseId ? { targetPurchaseId } : {}),
          source: {
            kind: "shop_order",
            externalKey: row.shopOrderId,
            checksum,
          },
          evidenceChecksum: checksum,
          extraction: { status: "ready", candidate: effectiveCandidate },
          extractionRevision: "shop@1",
          lineIds: effectiveCandidate.lines.map((_, i) => id + ":" + i),
          primaryDocumentImageId: null,
          screenshotImageId: null,
        });
        const resolvedCode = code ?? targetPurchaseId;
        if (resolvedCode) {
          shipmentPurchaseId = await resolveOrThrow(
            tx,
            "purchase",
            resolvedCode,
          );
          await q
            .update(shopOrder)
            .set({
              linkedPurchaseId: shipmentPurchaseId,
            })
            .where(eq(shopOrder.id, saved.id));
        } else if (legacyMatch) {
          shipmentPurchaseId = legacyMatch.id;
          await retainOrderAliases(tx, legacyMatch.id, candidate.orderAliases);
          await q
            .update(shopOrder)
            .set({
              linkedPurchaseId: legacyMatch.id,
            })
            .where(eq(shopOrder.id, saved.id));
        }
      }
    }
    const captures = shopShipmentCaptures(
      row.rawPayload,
      values.lastSyncedAt,
      parseShortcodeFor("shopOrder", saved.shortcode),
    );
    if (captures.length) {
      const parcelItems = shopShipmentLineItems(row.rawPayload);
      let currentPurchaseId = shipmentPurchaseId;
      for (const capture of captures) {
        const [linked] = currentPurchaseId
          ? await q
              .select({ code: purchase.shortcode })
              .from(purchase)
              .where(eq(purchase.id, currentPurchaseId))
          : [];
        const purchaseId = linked
          ? parseShortcodeFor("purchase", linked.code)
          : null;
        const recorded = await recordShipmentEvidence(
          tx,
          { ...capture, purchaseId },
          actorInRun(actor, runId),
        );
        const items = parcelItems.get(capture.source.trackingNumber);
        if (items?.length)
          for (const code of recorded.shipmentIds)
            await attachShopParcelItems(
              tx,
              {
                shipmentCode: code,
                purchaseId: currentPurchaseId,
                items,
              },
              actorInRun(actor, runId),
              saved.shortcode,
            );
        if (!currentPurchaseId) {
          const [refreshed] = await q
            .select({ linkedPurchaseId: shopOrder.linkedPurchaseId })
            .from(shopOrder)
            .where(eq(shopOrder.id, saved.id))
            .limit(1);
          if (refreshed?.linkedPurchaseId) {
            currentPurchaseId = refreshed.linkedPurchaseId;
            shipmentPurchaseId = refreshed.linkedPurchaseId;
          }
        }
      }
    }
    if (!shipmentPurchaseId) {
      const bridged = await findPurchaseForShopOrderViaShipment(tx, {
        id: saved.id,
        ledgerPartyId,
        vendorId,
      });
      if (bridged) {
        shipmentPurchaseId = bridged;
        await q
          .update(shopOrder)
          .set({ linkedPurchaseId: bridged })
          .where(
            and(eq(shopOrder.id, saved.id), isNull(shopOrder.linkedPurchaseId)),
          );
      }
    }
    if (shipmentPurchaseId)
      // Index Shop's identities on whichever Purchase this order converged
      // onto, so mail citing the Shopify id or status token finds it too.
      await retainUnclaimedOrderAliases(
        tx,
        shipmentPurchaseId,
        shopifyOrderAliases(row),
      );
    await auditShopOrderIntake(
      tx,
      actorInRun(actor, runId),
      previous,
      saved.id,
    );
    await recordChange(tx, { kind: "source", categories: ["shopOrder"] });
    return { purchaseId: shipmentPurchaseId };
  });
}

const RECOVERABLE_SHOP_ORDER_REASONS = new Set<AppErrorReason>([
  "CONSTRAINT_VIOLATION",
  "EXTERNAL_ID_CONFLICT",
  "VENDOR_IDENTITY_CHANGED",
  "ORDER_IDENTITY_CANDIDATE",
  "RUN_OPERATION_REPLAY_CONFLICT",
]);

function isTransientShopDbError(error: unknown): boolean {
  return (
    isTransactionTimeout(error) ||
    isTransientConnectionError(error, { allowBareSocketErrors: false }) ||
    isLockContention(error) ||
    isPgDeadlock(error)
  );
}

const NON_RECOVERABLE_SHOP_OWNERSHIP_RE =
  /does not own|no longer running|differs from the calling Run|requires its active Shop sync Run/iu;

/**
 * Per-order domain refusals (such as ambiguous seller resolution, booking
 * conflicts, or payload/evidence Zod validation errors) that should roll back
 * only the single order's savepoint, retain its raw `ShopOrder` evidence
 * unlinked, and let the rest of the page advance.
 */
export function isRecoverableShopOrderRefusal(error: unknown): boolean {
  if (isTransientShopDbError(error)) return false;
  const message = error instanceof Error ? error.message : String(error);
  if (NON_RECOVERABLE_SHOP_OWNERSHIP_RE.test(message)) {
    return false;
  }
  const appError = findErrorCause(
    error,
    (cause): cause is AppError => cause instanceof AppError,
  );
  if (appError) {
    if (NON_RECOVERABLE_SHOP_OWNERSHIP_RE.test(appError.message)) {
      return false;
    }
    if (RECOVERABLE_SHOP_ORDER_REASONS.has(appError.reason)) {
      return true;
    }
    if (appError.code !== "BAD_REQUEST") {
      return false;
    }
  }
  const zodError = findErrorCause(
    error,
    (cause): cause is z.ZodError => cause instanceof z.ZodError,
  );
  if (zodError) {
    return true;
  }
  return (
    /Shop seller identifiers belong to different vendors/iu.test(message) ||
    /different members/iu.test(message)
  );
}

/**
 * Retain raw `ShopOrder` source evidence without creating/linking a Vendor or
 * booking a Purchase. Used after a per-order savepoint rolls back an ambiguous
 * seller or booking refusal so the unresolved order stays visible in Cubby
 * while sync pagination advances without overriding safeguards.
 */
export function retainUnresolvedShopOrder(
  db: Database,
  actor: ActorContext,
  ledgerPartyId: LedgerPartyId,
  runId: RunId,
  mapped: MappedShopOrder,
) {
  if (actor.runId && actor.runId !== runId)
    throw new Error("The Shop sync Run differs from the calling Run.");
  return withMoneyLock(db, async (tx) => {
    const q = getDb(tx);
    const { row } = mapped;
    const replay = await prepareShopReplay(
      tx,
      actor,
      ledgerPartyId,
      runId,
      row,
    );
    if (replay.sourceOnly) {
      return { id: replay.id, shortcode: replay.shortcode };
    }
    await assertActiveShopRun(tx, actor, ledgerPartyId, runId);
    const { previous } = replay;
    const lastSyncedAt = new Date();
    const values = {
      ...row,
      ledgerPartyId,
      vendorId: previous?.vendorId ?? null,
      linkedPurchaseId: previous?.linkedPurchaseId ?? null,
      // On a still-linked Purchase, never stamp a changed checksum as
      // reconciled when booking rolled back, or the next identical payload
      // would skip booking.
      financialChecksum: previous?.linkedPurchaseId
        ? previous.financialChecksum === row.financialChecksum
          ? row.financialChecksum
          : null
        : row.financialChecksum,
      lastSyncedAt,
    };
    const saved = previous
      ? (
          await q
            .update(shopOrder)
            .set(values)
            .where(eq(shopOrder.id, previous.id))
            .returning()
        )[0]!
      : await insertWithShortcode(tx, "shopOrder", values);
    const shortcode = parseShortcodeFor("shopOrder", saved.shortcode);
    const captures = shopShipmentCaptures(
      row.rawPayload,
      lastSyncedAt,
      shortcode,
    );
    for (const capture of captures) {
      await withTransactionDatabase(tx, (sp) =>
        recordShipmentEvidence(
          sp,
          { ...capture, purchaseId: null },
          actorInRun(actor, runId),
        ),
      ).catch((error) => {
        if (!isRecoverableShopOrderRefusal(error)) throw error;
      });
    }
    await auditShopOrderIntake(
      tx,
      actorInRun(actor, runId),
      previous,
      saved.id,
    );
    await recordChange(tx, { kind: "source", categories: ["shopOrder"] });
    return { id: saved.id, shortcode };
  });
}

const storedShopOrderPayload = z.record(z.string(), z.json());

export async function reintakeUnlinkedShopifyOrders(
  db: Database,
  actor: ActorContext,
  ledgerPartyId: LedgerPartyId,
  runId: RunId,
  excludeShopOrderIds?: ReadonlySet<string>,
  limit = 25,
) {
  return withMoneyLock(db, async (tx) => {
    const orders = await getDb(tx)
      .select({
        shopOrderId: shopOrder.shopOrderId,
        vendorId: vendor.id,
        rawPayload: shopOrder.rawPayload,
      })
      .from(shopOrder)
      .leftJoin(
        vendor,
        and(eq(vendor.id, shopOrder.vendorId), notDeleted(vendor)),
      )
      .where(
        and(
          notDeleted(shopOrder),
          eq(shopOrder.ledgerPartyId, ledgerPartyId),
          eq(shopOrder.source, "shopify"),
          isNull(shopOrder.linkedPurchaseId),
          isNotNull(shopOrder.financialChecksum),
          excludeShopOrderIds?.size
            ? notInArray(shopOrder.shopOrderId, [...excludeShopOrderIds])
            : undefined,
        ),
      )
      // Rotate the page between Runs so retries reach beyond unresolved rows.
      .orderBy(sql`md5(${shopOrder.id}::text || ${runId}::text)`)
      .limit(limit);
    const thumbnails: Array<{
      purchaseId: PurchaseId;
      lines: readonly ExtractedPurchaseLine[];
    }> = [];
    for (const order of orders) {
      const payload = storedShopOrderPayload.safeParse(order.rawPayload);
      if (!payload.success) continue;
      const mapped = await mapShopOrder(payload.data).catch(
        (error: unknown) => {
          if (error instanceof z.ZodError) return null;
          throw error;
        },
      );
      if (
        !mapped?.candidate ||
        !mapped.row.financialChecksum ||
        mapped.row.shopOrderId !== order.shopOrderId
      )
        continue;
      const vendorId = await orderVendor(tx, mapped.row, {
        matchedVendorId: order.vendorId ?? undefined,
      });
      if (!vendorId) continue;
      const outcome = await withTransactionDatabase(tx, (sp) =>
        intakeShopOrder(sp, actor, ledgerPartyId, runId, mapped, vendorId),
      ).catch((error) => {
        if (!isRecoverableShopOrderRefusal(error)) throw error;
        return null;
      });
      if (
        outcome?.purchaseId &&
        mapped.candidate.lines.some((line) => line.imageUrl)
      )
        thumbnails.push({
          purchaseId: outcome.purchaseId,
          lines: mapped.candidate.lines,
        });
    }
    return thumbnails;
  });
}

/**
 * Link a materialized ShopOrder to a live Purchase, or unlink it when
 * `purchaseShortcode` is null.
 */
export async function linkShopOrderPurchase(
  db: Database,
  shopOrderShortcode: string,
  purchaseShortcode: string | null,
) {
  return withMoneyLock(db, async (tx) => {
    const q = getDb(tx);
    const [order] = await q
      .select({
        id: shopOrder.id,
        shortcode: shopOrder.shortcode,
        vendorId: shopOrder.vendorId,
        linkedPurchaseId: shopOrder.linkedPurchaseId,
      })
      .from(shopOrder)
      .where(
        and(eq(shopOrder.shortcode, shopOrderShortcode), notDeleted(shopOrder)),
      )
      .limit(1);
    if (!order) {
      throw new Error(`ShopOrder not found: ${shopOrderShortcode}`);
    }
    let targetPurchaseId: PurchaseId | null = null;
    let targetPurchaseShortcode: PurchaseShortcode | null = null;
    let nextVendorId = order.vendorId;
    if (purchaseShortcode !== null) {
      const [target] = await q
        .select({
          id: purchase.id,
          shortcode: purchase.shortcode,
          vendorId: purchase.vendorId,
        })
        .from(purchase)
        .where(
          and(eq(purchase.shortcode, purchaseShortcode), notDeleted(purchase)),
        )
        .limit(1);
      if (!target) {
        throw new Error(`Purchase not found: ${purchaseShortcode}`);
      }
      targetPurchaseId = target.id;
      targetPurchaseShortcode = parseShortcodeFor("purchase", target.shortcode);
      if (nextVendorId === null && target.vendorId !== null) {
        nextVendorId = target.vendorId;
      }
    }
    if (
      order.linkedPurchaseId !== targetPurchaseId ||
      order.vendorId !== nextVendorId
    ) {
      await q
        .update(shopOrder)
        .set({
          linkedPurchaseId: targetPurchaseId,
          vendorId: nextVendorId,
          updatedAt: new Date(),
        })
        .where(eq(shopOrder.id, order.id));
      await recordChange(tx, { kind: "source", categories: ["shopOrder"] });
    }
    return {
      id: parseShortcodeFor("shopOrder", order.shortcode),
      linkedPurchaseId: targetPurchaseShortcode,
    };
  });
}
