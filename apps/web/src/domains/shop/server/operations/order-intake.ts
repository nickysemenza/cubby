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
  type ShortcodeFor,
  type ShopOrderId,
  type VendorId,
  type RunId,
} from "@cubby/schemas/identifiers";
import {
  commitPurchaseImportOut,
  type ExtractedPurchaseLine,
} from "@cubby/schemas/purchase-import";
import {
  getErrorMessage,
  type AppErrorReason,
} from "@cubby/schemas/values/error-utils";
import { moneyToMinor } from "@cubby/schemas/values/money";
import { sha256Hex } from "@cubby/schemas/values/sha256";
import {
  and,
  between,
  count,
  desc,
  eq,
  gt,
  exists,
  inArray,
  isNotNull,
  isNull,
  notInArray,
  notExists,
  sql,
} from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { groupBy } from "es-toolkit";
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
import { findShopOrderTwins } from "~/domains/purchase-money/server/repo/shop-order-twin";
import { readImportSourceClaimFamily } from "~/domains/purchase-money/server/repo/source-claim-family";
import { foldPurchasePair } from "~/domains/purchase/server/repo/purchase";
import { importReviewGap } from "~/domains/run/server/repo/import-review-read";
import { recordShipmentEvidence } from "~/domains/shipment/server/repo/evidence";
import {
  hasShopParcelBinding,
  RETIRED_PACKAGE_REASON,
} from "~/domains/shipment/server/repo/evidence-intake";
import { findErrorCause } from "~/lib/error-diagnostics";
import { householdLocalDate, shiftPlainDate } from "~/lib/household-date";
import type { Database } from "~/server/db";
import {
  getDb,
  validateSavepoint,
  withTransactionDatabase,
} from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { textArrayParam } from "~/server/db/helpers/query";
import { withMoneyLock } from "~/server/db/money-lock";
import {
  run,
  runOperation,
  auditLog,
  shopOrder,
  entityExternalId,
  expense,
  financialTransactionAllocation,
  importPreparedOrder,
  importSourceOrder,
  purchase,
  sourceOrderObservation,
  vendor,
  vendorAccount,
} from "~/server/db/schema";
import {
  AppError,
  appErrorFromUnknown,
  createAppError,
} from "~/server/errors/app-error";
import {
  isLockContention,
  isPgDeadlock,
  isTransactionTimeout,
  isTransientConnectionError,
  translateDatabaseError,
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
import { scrubText } from "../policy/scrub";
import {
  shopShipmentCaptures,
  shopShipmentLineItems,
} from "../policy/shipments";
import { attachShopParcelItems } from "../repo/shop-parcel-items";
import { loadVariantOwners } from "../repo/variant-owners";
import { shopIdentityConflict } from "./order-identity";
import {
  legacyMailPurchase,
  orderVendor,
  resolveEmailShopPurchase,
} from "./order-relink";

const STATEMENT_LUMP_DAYS_BEFORE = 10;
const STATEMENT_LUMP_DAYS_AFTER = 3;
const statementLumpLine = alias(expense, "shop_lump_line");
const bookingOutcome =
  commitPurchaseImportOut.shape.items.element.shape.outcome;

/**
 * When a bank/card statement already created a bare 1-line unitemized Purchase
 * for this Vendor, member, and exact total, target it so Shop itemizes in place
 * instead of booking a duplicate Purchase. Caller already ruled out held order
 * aliases.
 */
async function matchingStatementLumpPurchase(
  db: Database,
  row: Pick<MappedShopOrder["row"], "placedAt" | "total" | "currency">,
  vendorId: VendorId,
  member: LedgerPartyId,
) {
  if (!row.placedAt || row.total === null || row.currency !== "USD")
    return null;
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
    const lineKey = (title: string, cost: bigint) =>
      `${normalizeLineTitle(title)}\u0000${cost}`;
    const expenseGroups = groupBy(remainingExpenses, (row) =>
      lineKey(row.name, row.cost!),
    );
    const lineGroups = groupBy(remainingLines, (entry) =>
      lineKey(entry.title, moneyToMinor(entry.amount!)),
    );
    for (const [key, expBucket] of Object.entries(expenseGroups)) {
      const lineBucket = lineGroups[key];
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
    const proven = candidates.filter((hit) => hit.proofTier === "proven");
    const exact = candidates.filter((hit) => hit.exactIdentifierMatch);
    if (
      proven.length > 1 ||
      exact.length > 1 ||
      (owner &&
        [...exact, ...proven].some((hit) => hit.productId !== owner.shortcode))
    )
      continue;
    let productCode = proven[0]
      ? parseShortcodeFor("product", proven[0].productId)
      : null;
    if (!productCode) {
      // Match bookConnectedOrder's hold policy. An item_number owner from
      // another source is a reason to hold, even if ranking omitted it.
      if (
        owner ||
        candidates.some(
          (hit) =>
            hit.exactIdentifierMatch ||
            hit.exactNameMatch ||
            hit.convergenceTier === "review_queue" ||
            hit.proofTier === "inferred" ||
            Boolean(hit.matchReason),
        )
      )
        continue;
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

async function hasHeldShopFinancialReview(
  tx: Database,
  ledgerPartyId: LedgerPartyId,
  shopOrderId: string,
  purchaseId: PurchaseId,
  checksum: string,
) {
  const fix = importReviewGap.proposedFix;
  const [held] = await getDb(tx)
    .select({ id: sourceOrderObservation.id })
    .from(sourceOrderObservation)
    .innerJoin(
      importReviewGap,
      sql`${fix}->>'observationId' = ${sourceOrderObservation.id}::text`,
    )
    .where(
      and(
        notDeleted(sourceOrderObservation),
        eq(sourceOrderObservation.ledgerPartyId, ledgerPartyId),
        eq(sourceOrderObservation.sourceKind, "shop_order"),
        eq(sourceOrderObservation.sourceExternalKey, shopOrderId),
        eq(sourceOrderObservation.checksum, checksum),
        eq(importReviewGap.ledgerPartyId, ledgerPartyId),
        eq(importReviewGap.entityKind, "purchase"),
        eq(importReviewGap.entityId, purchaseId),
        eq(importReviewGap.kind, "source_financial_changed"),
        eq(importReviewGap.active, true),
        sql`${fix}->>'kind' = 'reconcile_source_order'`,
        sql`${fix}->>'purchaseId' = ${purchaseId}`,
        sql`${fix}#>>'{source,checksum}' = ${checksum}`,
      ),
    )
    .limit(1);
  return Boolean(held);
}

async function hasAcceptedShopBooking(
  tx: Database,
  ledgerPartyId: LedgerPartyId,
  externalKey: string,
  checksum: string,
  target: {
    id: PurchaseId;
    code: ShortcodeFor<"purchase">;
    shopOrderId: ShopOrderId;
  },
) {
  const q = getDb(tx);
  const family = await readImportSourceClaimFamily(q, {
    ledgerPartyId,
    kind: "shop_order",
    externalKey,
  });
  if (family) {
    const associations = await q
      .select({
        purchaseId: importSourceOrder.purchaseId,
        checksum: importSourceOrder.checksum,
      })
      .from(importSourceOrder)
      .where(
        and(
          inArray(
            importSourceOrder.sourceClaimId,
            family.members.map(({ id }) => id),
          ),
          isNotNull(importSourceOrder.purchaseId),
        ),
      )
      .limit(2);
    // A member's accepted reconciliation supersedes the original booking.
    if (associations.length) {
      return (
        associations.length === 1 &&
        associations[0]?.purchaseId === target.id &&
        associations[0].checksum === checksum
      );
    }
  }
  const auditedBooking = sql`${auditLog.changes}->'acceptedBooking'->'to'`;
  const [lastBooking] = await q
    .select({
      purchaseId: sql<string>`${auditedBooking}->>'purchaseId'`,
      checksum: sql<string>`${auditedBooking}->>'checksum'`,
    })
    .from(auditLog)
    .where(
      and(
        eq(auditLog.entityKind, "shopOrder"),
        eq(auditLog.entityId, target.shopOrderId),
        isNotNull(auditedBooking),
      ),
    )
    .orderBy(desc(auditLog.createdAt), desc(auditLog.id))
    .limit(1);
  if (lastBooking)
    return (
      lastBooking.purchaseId === target.id && lastBooking.checksum === checksum
    );
  // Ordinary Shop booking does not create a reconciliation association.
  // Older rows can prove acceptance with the exact atomic commit receipt.
  const [receipt] = await q
    .select({ id: runOperation.id })
    .from(importPreparedOrder)
    .innerJoin(run, eq(run.id, importPreparedOrder.runId))
    .innerJoin(
      runOperation,
      and(
        eq(runOperation.runId, run.id),
        sql`${runOperation.operationId} = 'commit:' || ${importPreparedOrder.itemOperationId}`,
      ),
    )
    .where(
      and(
        eq(run.ledgerPartyId, ledgerPartyId),
        eq(run.purpose, "shop_sync"),
        notDeleted(run),
        eq(importPreparedOrder.sourceKind, "shop_order"),
        eq(importPreparedOrder.sourceExternalKey, externalKey),
        eq(importPreparedOrder.sourceChecksum, checksum),
        eq(importPreparedOrder.evidenceChecksum, checksum),
        eq(runOperation.kind, "commit_purchase_import"),
        eq(runOperation.state, "completed"),
        sql`EXISTS (
          SELECT 1 FROM jsonb_array_elements(${runOperation.result}->'items') item
          WHERE item->>'stableOrderId' = ${importPreparedOrder.stableOrderId}
            AND item->>'purchaseId' = ${target.code}
            AND item->>'outcome' IN (${bookingOutcome.enum.created}, ${bookingOutcome.enum.updated})
        )`,
      ),
    )
    .limit(1);
  return Boolean(receipt);
}

async function prepareShopReplay(
  tx: Database,
  actor: ActorContext,
  ledgerPartyId: LedgerPartyId,
  runId: RunId,
  row: MappedShopOrder["row"],
  lastSyncedAt: Date,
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
      livePurchase: { id: purchase.id, code: purchase.shortcode },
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
  const held =
    prior?.livePurchase && row.financialChecksum
      ? await hasHeldShopFinancialReview(
          tx,
          ledgerPartyId,
          row.shopOrderId,
          prior.livePurchase.id,
          row.financialChecksum,
        )
      : false;
  if (previous?.linkedPurchaseId && (!prior?.livePurchase || held)) {
    // Keep the broken link or pending financial review visible in Work.
    await assertActiveShopRun(tx, actor, ledgerPartyId, runId);
    await q
      .update(shopOrder)
      .set({
        ...row,
        // A changed total has not been reconciled. A later restore must
        // take the full booking path even if the next payload is identical.
        financialChecksum:
          !held && previous.financialChecksum === row.financialChecksum
            ? row.financialChecksum
            : null,
        lastSyncedAt,
      })
      .where(eq(shopOrder.id, previous.id));
    // Shipment evidence can advance independently of the financial hold.
    const finished = await finishUnresolvedShopOrder(
      tx,
      actorInRun(actor, runId),
      previous,
      previous,
      row,
      lastSyncedAt,
    );
    return { sourceOnly: true, id: previous.id, ...finished } as const;
  }
  // Older rows could stamp a payload checksum before booking or convergence.
  if (
    previous &&
    prior?.livePurchase &&
    row.financialChecksum &&
    previous.financialChecksum === row.financialChecksum &&
    !(await hasAcceptedShopBooking(
      tx,
      ledgerPartyId,
      row.shopOrderId,
      row.financialChecksum,
      {
        id: prior.livePurchase.id,
        code: parseShortcodeFor("purchase", prior.livePurchase.code),
        shopOrderId: previous.id,
      },
    ))
  ) {
    return {
      sourceOnly: false,
      previous: { ...previous, financialChecksum: null },
    } as const;
  }
  return { sourceOnly: false, previous } as const;
}

async function shopOrderReplayValues(
  tx: Database,
  { row, candidate }: MappedShopOrder,
  previous: Awaited<ReturnType<typeof prepareShopReplay>>["previous"],
  vendorId: Awaited<ReturnType<typeof orderVendor>>,
  ledgerPartyId: LedgerPartyId,
  lastSyncedAt: Date,
) {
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
  const unchangedPurchaseId =
    linkedPurchaseId === previous?.linkedPurchaseId &&
    previous?.financialChecksum === row.financialChecksum
      ? linkedPurchaseId
      : null;
  return {
    unchangedPurchaseId,
    values: {
      ...row,
      ledgerPartyId,
      vendorId,
      linkedPurchaseId,
      // Booking reads this checksum as part of its purchaser proof. It stays
      // inside this transaction until booking succeeds or the hold clears it.
      financialChecksum:
        (candidate && vendorId) || unchangedPurchaseId
          ? row.financialChecksum
          : null,
      lastSyncedAt,
    },
  };
}

async function shopBookingAliasOwner(
  tx: Database,
  aliases: NonNullable<MappedShopOrder["candidate"]>["orderAliases"],
  linkedPurchaseId: PurchaseId | null | undefined,
) {
  const owner = await purchaseForOrderAliases(tx, aliases);
  if (owner && linkedPurchaseId && owner !== linkedPurchaseId)
    throw createAppError(
      "EXTERNAL_ID_CONFLICT",
      "Shop order identifiers belong to a different Purchase than its current link.",
    );
  return owner;
}

async function recordAcceptedShopBooking(
  tx: Database,
  actor: ActorContext,
  saved: Pick<
    typeof shopOrder.$inferSelect,
    "id" | "shopOrderId" | "ledgerPartyId"
  >,
  purchaseId: PurchaseId,
  checksum: string,
) {
  if (
    await hasHeldShopFinancialReview(
      tx,
      saved.ledgerPartyId,
      saved.shopOrderId,
      purchaseId,
      checksum,
    )
  )
    return;
  await logAuditEntry(tx, actor, {
    entityKind: "shopOrder",
    entityId: saved.id,
    action: "update",
    changes: { acceptedBooking: { from: null, to: { purchaseId, checksum } } },
  });
}

async function assertShopIntakeIdentity(
  tx: Database,
  { row, candidate }: MappedShopOrder,
  linkedPurchaseId: PurchaseId | null,
) {
  if (
    await shopIdentityConflict(
      tx,
      row,
      linkedPurchaseId,
      Boolean(candidate) || row.source === "email",
    )
  )
    throw createAppError(
      "EXTERNAL_ID_CONFLICT",
      "Shop order identity conflicts with its existing associations.",
    );
}

async function assertResolvedShopIdentity(
  tx: Database,
  row: MappedShopOrder["row"],
  linkedPurchaseId: PurchaseId | null,
  previousPurchaseId: PurchaseId | null | undefined,
) {
  if (
    row.source !== "email" &&
    (!linkedPurchaseId || linkedPurchaseId === previousPurchaseId)
  )
    return;
  if (await shopIdentityConflict(tx, row, linkedPurchaseId))
    throw createAppError(
      "EXTERNAL_ID_CONFLICT",
      "Resolved Purchase conflicts with Shop order identity.",
    );
}

async function upsertShopOrder(
  tx: Database,
  previous: { id: ShopOrderId } | undefined,
  values: Omit<typeof shopOrder.$inferInsert, "id" | "shortcode">,
) {
  if (previous) {
    return (
      await getDb(tx)
        .update(shopOrder)
        .set(values)
        .where(eq(shopOrder.id, previous.id))
        .returning()
    )[0]!;
  }
  return insertWithShortcode(tx, "shopOrder", values);
}

async function tryFoldCreatedShopCopy(
  tx: Database,
  actor: ActorContext,
  copyId: PurchaseId,
): Promise<PurchaseId | null> {
  const twinId = (await findShopOrderTwins(tx, [copyId])).get(copyId);
  if (!twinId) return null;
  const pairRows = await getDb(tx)
    .select({
      id: purchase.id,
      shortcode: purchase.shortcode,
      orderId: purchase.orderId,
    })
    .from(purchase)
    .where(and(inArray(purchase.id, [twinId, copyId]), notDeleted(purchase)));
  const paidRow = pairRows.find((entry) => entry.id === twinId);
  const copyRow = pairRows.find((entry) => entry.id === copyId);
  if (!paidRow || !copyRow) return null;
  try {
    const folded = await withShopSavepoint(tx, (sp) =>
      foldPurchasePair(sp, {
        primary: paidRow,
        secondary: copyRow,
        actor,
      }),
    );
    return folded.keeper.id;
  } catch (error) {
    if (appErrorFromUnknown(error)?.reason !== "CONSTRAINT_VIOLATION")
      throw error;
    return null;
  }
}

async function unnumberedCopyId(
  tx: Database,
  outcome: string | undefined,
  purchaseId: PurchaseId,
): Promise<PurchaseId | null> {
  if (outcome !== "created") return null;
  const [created] = await getDb(tx)
    .select({ orderId: purchase.orderId })
    .from(purchase)
    .where(and(eq(purchase.id, purchaseId), notDeleted(purchase)))
    .limit(1);
  return created && created.orderId === null ? purchaseId : null;
}

async function finalizeShopOrderIntakePurchase(
  tx: Database,
  input: {
    actor: ActorContext;
    saved: Pick<
      typeof shopOrder.$inferSelect,
      "id" | "shortcode" | "shopOrderId" | "ledgerPartyId"
    >;
    row: MappedShopOrder["row"];
    candidate: MappedShopOrder["candidate"];
    ledgerPartyId: LedgerPartyId;
    vendorId: VendorId | null;
    shipmentPurchaseId: PurchaseId | null;
    aliasesRetainedFor: PurchaseId | null;
    bookedChecksum: string | null;
    createdUnnumberedCopyId: PurchaseId | null;
    detachedItems: readonly Omit<
      Parameters<typeof attachShopParcelItems>[1],
      "purchaseId"
    >[];
  },
): Promise<PurchaseId | null> {
  let { shipmentPurchaseId, aliasesRetainedFor } = input;
  if (!shipmentPurchaseId) {
    const bridged = await findPurchaseForShopOrderViaShipment(tx, {
      id: input.saved.id,
      ledgerPartyId: input.ledgerPartyId,
      vendorId: input.vendorId,
    });
    if (bridged) {
      shipmentPurchaseId = bridged;
      await getDb(tx)
        .update(shopOrder)
        .set({ linkedPurchaseId: bridged })
        .where(
          and(
            eq(shopOrder.id, input.saved.id),
            isNull(shopOrder.linkedPurchaseId),
          ),
        );
    }
  }
  if (
    input.createdUnnumberedCopyId &&
    shipmentPurchaseId === input.createdUnnumberedCopyId
  ) {
    const foldedKeeperId = await tryFoldCreatedShopCopy(
      tx,
      input.actor,
      input.createdUnnumberedCopyId,
    );
    if (foldedKeeperId) {
      shipmentPurchaseId = foldedKeeperId;
      if (aliasesRetainedFor === input.createdUnnumberedCopyId)
        aliasesRetainedFor = null;
    }
  }
  if (shipmentPurchaseId) {
    // A previously purchased parcel rejects attachments under a null
    // purchase or before folding into its paid twin. Try again now that
    // the Shop order has converged.
    if (shipmentPurchaseId !== input.createdUnnumberedCopyId) {
      for (const items of input.detachedItems) {
        await attachShopParcelItems(
          tx,
          { ...items, purchaseId: shipmentPurchaseId },
          input.actor,
          input.saved.shortcode,
        );
      }
    }

    // Index Shop's identities on whichever Purchase this order converged
    // onto. The replay's strict check already retained matching aliases.
    const aliases = shopifyOrderAliases(input.row).filter(
      (alias) =>
        shipmentPurchaseId !== aliasesRetainedFor ||
        !input.candidate?.orderAliases?.some(
          (retained) =>
            retained.source === alias.source &&
            retained.kind === alias.kind &&
            retained.value === alias.value,
        ),
    );
    await retainUnclaimedOrderAliases(tx, shipmentPurchaseId, aliases);
  }
  if (input.bookedChecksum && shipmentPurchaseId) {
    await recordAcceptedShopBooking(
      tx,
      input.actor,
      input.saved,
      shipmentPurchaseId,
      input.bookedChecksum,
    );
  }
  return shipmentPurchaseId;
}

export function intakeShopOrder(
  db: Database,
  actor: ActorContext,
  ledgerPartyId: LedgerPartyId,
  runId: RunId,
  mapped: MappedShopOrder,
  matchedVendorId?: VendorId,
  fetchedAt = new Date(),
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
      fetchedAt,
    );
    if (replay.sourceOnly)
      return {
        purchaseId: null,
        shopOrder: replay.shopOrder,
        refusal: replay.refusal,
      };
    const { previous } = replay;
    await assertShopIntakeIdentity(
      tx,
      mapped,
      previous?.linkedPurchaseId ?? null,
    );
    const vendorId = await orderVendor(tx, row, { actor, matchedVendorId });
    const { unchangedPurchaseId, values } = await shopOrderReplayValues(
      tx,
      mapped,
      previous,
      vendorId,
      ledgerPartyId,
      fetchedAt,
    );
    await assertResolvedShopIdentity(
      tx,
      row,
      values.linkedPurchaseId,
      previous?.linkedPurchaseId,
    );
    const saved = await upsertShopOrder(tx, previous, values);
    let shipmentPurchaseId = saved.linkedPurchaseId;
    let aliasesRetainedFor: PurchaseId | null = null;
    let bookedChecksum: string | null = null;
    let createdUnnumberedCopyId: PurchaseId | null = null;
    const checksum = row.financialChecksum;
    if (candidate && checksum && !vendorId && !unchangedPurchaseId)
      return {
        purchaseId: null,
        ...(await finishUnresolvedShopOrder(
          tx,
          actorInRun(actor, runId),
          previous,
          saved,
          row,
          values.lastSyncedAt,
        )),
      };
    if (candidate && checksum && vendorId) {
      if (unchangedPurchaseId) {
        await retainOrderAliases(
          tx,
          unchangedPurchaseId,
          candidate.orderAliases,
        );
        aliasesRetainedFor = unchangedPurchaseId;
        await healUnlinkedShopLines(
          tx,
          actorInRun(actor, runId),
          vendorId,
          unchangedPurchaseId,
          candidate,
        );
      } else {
        const [seller] = await q
          .select({ shortcode: vendor.shortcode })
          .from(vendor)
          .where(and(notDeleted(vendor), eq(vendor.id, vendorId)));
        if (!seller) throw new Error("Shop seller is no longer available.");
        const aliasOwner = await shopBookingAliasOwner(
          tx,
          candidate.orderAliases,
          previous?.linkedPurchaseId,
        );
        // A priced upgrade can arrive after deletion removed the order aliases.
        // Keep the existing target subject to the normal booking conflict checks.
        const existingTarget = await liveShopTarget(
          tx,
          previous,
          vendorId,
          ledgerPartyId,
        );
        const legacyMatch =
          existingTarget || candidate.orderId || aliasOwner
            ? null
            : await legacyMailPurchase(tx, row, vendorId, ledgerPartyId);
        const matchedOrderId =
          candidate.orderId ?? legacyMatch?.orderId ?? null;
        const targetPurchaseId =
          existingTarget ??
          (matchedOrderId || aliasOwner
            ? null
            : await matchingStatementLumpPurchase(
                tx,
                row,
                vendorId,
                ledgerPartyId,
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
        const booking = await bookConnectedOrder(tx, actor, runId, {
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
        if (booking?.outcome === "conflict" || !booking?.purchaseId) {
          await q
            .update(shopOrder)
            .set({
              linkedPurchaseId: previous?.linkedPurchaseId ?? null,
              financialChecksum: null,
            })
            .where(eq(shopOrder.id, saved.id));
          return {
            purchaseId: null,
            ...(await finishUnresolvedShopOrder(
              tx,
              actorInRun(actor, runId),
              previous,
              saved,
              row,
              values.lastSyncedAt,
            )),
          };
        }
        shipmentPurchaseId = await resolveOrThrow(
          tx,
          "purchase",
          booking.purchaseId,
        );
        await q
          .update(shopOrder)
          .set({ linkedPurchaseId: shipmentPurchaseId })
          .where(eq(shopOrder.id, saved.id));
        bookedChecksum = checksum;
        createdUnnumberedCopyId = await unnumberedCopyId(
          tx,
          booking.outcome,
          shipmentPurchaseId,
        );
      }
    }
    const savedCode = parseShortcodeFor("shopOrder", saved.shortcode);
    let refusal: string | null = null;
    const captures = shopShipmentCaptures(
      row.rawPayload,
      values.lastSyncedAt,
      savedCode,
    );
    const detachedItems: Array<
      Omit<Parameters<typeof attachShopParcelItems>[1], "purchaseId">
    > = [];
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
        refusal = parcelRefusal(refusal, recorded);
        const items = parcelItems.get(capture.source.trackingNumber);
        if (items?.length) {
          for (const code of recorded.shipmentIds) {
            const parcel = { shipmentCode: code, items };
            const attached = await attachShopParcelItems(
              tx,
              { ...parcel, purchaseId: currentPurchaseId },
              actorInRun(actor, runId),
              saved.shortcode,
            );
            if (
              !attached &&
              (!currentPurchaseId ||
                currentPurchaseId === createdUnnumberedCopyId)
            )
              detachedItems.push(parcel);
          }
        }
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
    shipmentPurchaseId = await finalizeShopOrderIntakePurchase(tx, {
      actor: actorInRun(actor, runId),
      saved,
      row,
      candidate,
      ledgerPartyId,
      vendorId,
      shipmentPurchaseId,
      aliasesRetainedFor,
      bookedChecksum,
      createdUnnumberedCopyId,
      detachedItems,
    });
    await auditShopOrderIntake(
      tx,
      actorInRun(actor, runId),
      previous,
      saved.id,
    );
    await recordChange(tx, { kind: "source", categories: ["shopOrder"] });
    return { purchaseId: shipmentPurchaseId, shopOrder: savedCode, refusal };
  });
}

/** The first reason a Shop parcel was not recorded, unless a member had removed it. */
const parcelRefusal = (
  earlier: string | null,
  recorded: Awaited<ReturnType<typeof recordShipmentEvidence>>,
) =>
  earlier ??
  recorded.unresolvedPackages.find(
    ({ reason }) => reason !== RETIRED_PACKAGE_REASON,
  )?.reason ??
  null;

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
 * Write one order or package of a page in its own savepoint, including the
 * identity checks that would otherwise run when the whole page commits.
 */
function withShopSavepoint<T>(
  db: Database,
  write: (savepoint: Database) => Promise<T>,
): Promise<T> {
  return withTransactionDatabase(db, async (savepoint) => {
    const result = await write(savepoint);
    try {
      await validateSavepoint(savepoint);
    } catch (error) {
      throw translateDatabaseError(error) ?? error;
    }
    return result;
  });
}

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
  fetchedAt = new Date(),
) {
  if (actor.runId && actor.runId !== runId)
    throw new Error("The Shop sync Run differs from the calling Run.");
  return withMoneyLock(db, async (tx) => {
    const { row } = mapped;
    const replay = await prepareShopReplay(
      tx,
      actor,
      ledgerPartyId,
      runId,
      row,
      fetchedAt,
    );
    if (replay.sourceOnly)
      return { id: replay.id, shortcode: replay.shopOrder };
    await assertActiveShopRun(tx, actor, ledgerPartyId, runId);
    const { previous } = replay;
    const values = {
      ...row,
      ledgerPartyId,
      vendorId: previous?.vendorId ?? null,
      linkedPurchaseId: previous?.linkedPurchaseId ?? null,
      // Retain a checksum only when it already belongs to the linked booking.
      financialChecksum:
        previous?.linkedPurchaseId &&
        previous.financialChecksum === row.financialChecksum
          ? row.financialChecksum
          : null,
      lastSyncedAt: fetchedAt,
    };
    const saved = await upsertShopOrder(tx, previous, values);
    const { shopOrder: shortcode } = await finishUnresolvedShopOrder(
      tx,
      actorInRun(actor, runId),
      previous,
      saved,
      row,
      fetchedAt,
    );
    return { id: saved.id, shortcode };
  });
}

async function finishUnresolvedShopOrder(
  tx: Database,
  actor: ActorContext,
  previous: Parameters<typeof auditShopOrderIntake>[2],
  saved: Pick<typeof shopOrder.$inferSelect, "id" | "shortcode">,
  row: MappedShopOrder["row"],
  lastSyncedAt: Date,
) {
  const shortcode = parseShortcodeFor("shopOrder", saved.shortcode);
  let refusal: string | null = null;
  // Financial refusal alone does not invalidate parcel evidence. Conflicting
  // order identities do: only a previously established source-package binding
  // may receive more scans until the identity is reconciled.
  for (const capture of shopShipmentCaptures(
    row.rawPayload,
    lastSyncedAt,
    shortcode,
  )) {
    const [linkedOrder] = await getDb(tx)
      .select({ purchaseId: shopOrder.linkedPurchaseId })
      .from(shopOrder)
      .where(eq(shopOrder.id, saved.id));
    if (
      (await shopIdentityConflict(tx, row, linkedOrder?.purchaseId ?? null)) &&
      !(await hasShopParcelBinding(
        tx,
        shortcode,
        capture.source.trackingNumber,
        linkedOrder?.purchaseId ?? null,
      ))
    ) {
      refusal ??= "Shop order identity conflicts with its associations.";
      continue;
    }
    await withShopSavepoint(tx, async (sp) => {
      const [linked] = await getDb(sp)
        .select({ code: purchase.shortcode })
        .from(shopOrder)
        .innerJoin(
          purchase,
          and(
            eq(purchase.id, shopOrder.linkedPurchaseId),
            notDeleted(purchase),
          ),
        )
        .where(and(eq(shopOrder.id, saved.id), notDeleted(shopOrder)));
      const purchaseId = linked
        ? parseShortcodeFor("purchase", linked.code)
        : null;
      refusal = parcelRefusal(
        refusal,
        await recordShipmentEvidence(sp, { ...capture, purchaseId }, actor),
      );
    }).catch((error) => {
      if (!isRecoverableShopOrderRefusal(error)) throw error;
      refusal ??= scrubText(getErrorMessage(error));
    });
  }
  await auditShopOrderIntake(tx, actor, previous, saved.id);
  await recordChange(tx, { kind: "source", categories: ["shopOrder"] });
  return { shopOrder: shortcode, refusal };
}

/**
 * Write an order as Shop had it at `fetchedAt`, unless a later fetch is already
 * stored: two wakes can hold the same page, and the older must not undo the newer.
 */
export const unlessStoredNewer = <T>(
  db: Database,
  ledgerPartyId: LedgerPartyId,
  { row }: MappedShopOrder,
  fetchedAt: Date,
  write: (tx: Database) => Promise<T>,
) =>
  withMoneyLock(db, async (tx) => {
    const [newer] = await getDb(tx)
      .select({ id: shopOrder.id })
      .from(shopOrder)
      .where(
        and(
          notDeleted(shopOrder),
          eq(shopOrder.ledgerPartyId, ledgerPartyId),
          eq(shopOrder.shopOrderId, row.shopOrderId),
          gt(shopOrder.lastSyncedAt, fetchedAt),
        ),
      );
    return newer ? null : write(tx);
  });

/**
 * Intake one order in the caller's transaction, or retain it unresolved there
 * when it is refused. `refusal` says what is still missing: the whole order,
 * or a parcel of an order that was otherwise recorded.
 */
export async function attemptShopOrder(
  tx: Database,
  actor: ActorContext,
  ledgerPartyId: LedgerPartyId,
  runId: RunId,
  mapped: MappedShopOrder,
  fetchedAt: Date,
) {
  try {
    const { purchaseId, shopOrder, refusal } = await withShopSavepoint(
      tx,
      (sp) =>
        intakeShopOrder(
          sp,
          actor,
          ledgerPartyId,
          runId,
          mapped,
          undefined,
          fetchedAt,
        ),
    );
    const lines = mapped.candidate?.lines ?? [];
    return {
      shopOrder,
      refusal,
      thumbnails:
        purchaseId && lines.some((line) => line.imageUrl)
          ? { purchaseId, lines }
          : null,
    };
  } catch (error) {
    if (!isRecoverableShopOrderRefusal(error)) throw error;
    const retained = await withTransactionDatabase(tx, (sp) =>
      retainUnresolvedShopOrder(
        sp,
        actor,
        ledgerPartyId,
        runId,
        mapped,
        fetchedAt,
      ),
    );
    return {
      shopOrder: retained.shortcode,
      refusal: scrubText(getErrorMessage(error)),
      thumbnails: null,
    };
  }
}

const storedShopOrderPayload = z.record(z.string(), z.json());

/**
 * Try again the stored Shopify orders that have no Purchase yet, each in its
 * own `inTransaction`, so a member's edit waits for one order.
 */
export async function reintakeUnlinkedShopifyOrders(
  db: Database,
  actor: ActorContext,
  ledgerPartyId: LedgerPartyId,
  runId: RunId,
  excludeShopOrderIds?: ReadonlySet<string>,
  inTransaction: <T>(write: (tx: Database) => Promise<T>) => Promise<T> = (
    write,
  ) => withTransactionDatabase(db, write),
  thumbnails: Array<{
    purchaseId: PurchaseId;
    lines: readonly ExtractedPurchaseLine[];
  }> = [],
) {
  const unlinked = and(
    notDeleted(shopOrder),
    eq(shopOrder.ledgerPartyId, ledgerPartyId),
    eq(shopOrder.source, "shopify"),
    isNull(shopOrder.linkedPurchaseId),
    sql`${shopOrder.rawPayload}->'line_items'->0 IS NOT NULL`,
  );
  const due = await getDb(db)
    .select({ id: shopOrder.id })
    .from(shopOrder)
    .where(
      and(
        unlinked,
        excludeShopOrderIds?.size
          ? notInArray(shopOrder.shopOrderId, [...excludeShopOrderIds])
          : undefined,
      ),
    )
    // Rotate the page between Runs so retries reach beyond unresolved rows.
    .orderBy(sql`md5(${shopOrder.id}::text || ${runId}::text)`)
    .limit(25);

  const reintake = async (tx: Database, id: ShopOrderId) => {
    const [order] = await getDb(tx)
      .select({
        shopOrderId: shopOrder.shopOrderId,
        vendorId: vendor.id,
        rawPayload: shopOrder.rawPayload,
        lastSyncedAt: shopOrder.lastSyncedAt,
      })
      .from(shopOrder)
      .leftJoin(
        vendor,
        and(eq(vendor.id, shopOrder.vendorId), notDeleted(vendor)),
      )
      .where(and(unlinked, eq(shopOrder.id, id)));
    const payload = storedShopOrderPayload.safeParse(order?.rawPayload);
    if (!order || !payload.success) return null;
    const mapped = await mapShopOrder(payload.data).catch((error: unknown) => {
      if (error instanceof z.ZodError) return null;
      throw error;
    });
    const candidate = mapped?.candidate;
    if (
      !candidate ||
      !mapped.row.financialChecksum ||
      mapped.row.shopOrderId !== order.shopOrderId
    )
      return null;
    const outcome = await withShopSavepoint(tx, async (sp) => {
      const vendorId = await orderVendor(sp, mapped.row, {
        matchedVendorId: order.vendorId ?? undefined,
      });
      if (!vendorId) return null;
      return intakeShopOrder(
        sp,
        actor,
        ledgerPartyId,
        runId,
        mapped,
        vendorId,
        order.lastSyncedAt,
      );
    }).catch((error) => {
      if (!isRecoverableShopOrderRefusal(error)) throw error;
      return null;
    });
    return outcome?.purchaseId && candidate.lines.some((line) => line.imageUrl)
      ? { purchaseId: outcome.purchaseId, lines: candidate.lines }
      : null;
  };

  for (const { id } of due) {
    const task = await inTransaction((tx) =>
      withMoneyLock(tx, (locked) => reintake(locked, id)),
    );
    if (task) thumbnails.push(task);
  }
  return thumbnails;
}
