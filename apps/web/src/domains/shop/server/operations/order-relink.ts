import type { ActorContext } from "@cubby/schemas/context";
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
} from "@cubby/schemas/identifiers";
import { shipmentTrackingComparisonKey } from "@cubby/schemas/shipment-fields";
import { statementMerchantKey } from "@cubby/schemas/statement-answers";
import {
  and,
  asc,
  eq,
  gt,
  inArray,
  isNotNull,
  isNull,
  ne,
  notExists,
  or,
  sql,
  type SQL,
} from "drizzle-orm";
import { z } from "zod";

import { resolveImportVendor } from "~/domains/purchase-import/server/repo/import-vendor";
import {
  findPurchaseForShopOrderViaShipment,
  purchaseOwnerMatchesPartySql,
  readShopOrderBridgeCandidates,
  shopOrderBridgeCandidatesChanged,
  type ShopOrderBridgeCandidates,
  type ShopOrderShipmentBridgeInput,
} from "~/domains/purchase-money/server/repo/fulfillment-graph";
import {
  purchaseForOrderAliases,
  retainOrderAliases,
} from "~/domains/purchase-money/server/repo/order-aliases";
import {
  normalizeOrderKey,
  vendorOrderIdsSql,
} from "~/domains/purchase-money/server/repo/order-identity";
import { normalizedOrderIdSql } from "~/domains/purchase-money/server/repo/order-identity-sql";
import { shipmentTrackingComparisonKeySql } from "~/domains/shipment/server/repo/shipment-identity-sql";
import { vendorPair } from "~/domains/vendor/server/policy/vendor-identity";
import { vendorIdentityMatches } from "~/domains/vendor/server/repo/vendor";
import { readDistinctVendorPairs } from "~/domains/vendor/server/repo/vendor-name-match";
import { householdLocalDate } from "~/lib/household-date";
import type { Database } from "~/server/db";
import { textArrayParam } from "~/server/db/helpers/array-param";
import { getDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { withMoneyLock } from "~/server/db/money-lock";
import {
  entityExternalId,
  purchase,
  shopOrder,
  vendorAccount,
} from "~/server/db/schema";
import { sqlEnumConstant } from "~/server/db/sql-enum";
import { recordChange } from "~/server/generic/changes/repo/change";
import { ensureExternalSources } from "~/server/generic/entity-links/repo/entity-external-ids";
import type { DirectPageClaim } from "~/server/workflows/background-tasks/direct-page";

import { shopifyOrderAliases, shopPrintedOrderNumber } from "../policy/order";
import { findPurchaseForShopOrderViaEmails } from "../repo/shop-order-emails";
import { readShopSellerIdentifiers } from "../repo/shop-seller-identifiers";
import {
  shopIdentityConflict,
  shopOrderAliasOwner,
  shopSellerIdentityConflict,
} from "./order-identity";

type ShopOrderRow = typeof shopOrder.$inferSelect;

type SellerVendor = {
  id: string;
  name: string;
  aliases: readonly string[];
};

const normalizedSellerKey = (value: string) =>
  value
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, " ")
    .trim();

export function disambiguateShopSeller<Row extends SellerVendor>(
  sellerName: string,
  matches: readonly Row[],
  vendorsWithPurchases: ReadonlySet<string>,
  distinctPairs: ReadonlySet<string>,
): Row | null {
  const named = (keyFor: (value: string) => string) => {
    const key = keyFor(sellerName);
    return key
      ? matches.filter((candidate) =>
          [candidate.name, ...candidate.aliases].some(
            (label) => keyFor(label) === key,
          ),
        )
      : [];
  };
  const exact = named(statementMerchantKey);
  const candidates = exact.length ? exact : named(normalizedSellerKey);
  const [winner] = candidates;
  if (!winner || candidates.length > 1) return null;
  return matches.some(
    (rival) =>
      rival.id !== winner.id &&
      vendorsWithPurchases.has(rival.id) &&
      !distinctPairs.has(vendorPair(winner.id, rival.id).join("|")),
  )
    ? null
    : winner;
}

export async function orderVendor(
  db: Database,
  row: Pick<
    ShopOrderRow,
    "shopifyShopId" | "myshopifyDomain" | "sellerDomain" | "sellerName"
  > & { source: string },
  {
    actor,
    matchedVendorId,
  }: { actor?: ActorContext; matchedVendorId?: VendorId } = {},
) {
  const q = getDb(db);
  const { ids, known } = await readShopSellerIdentifiers(db, row);
  const owners = new Set(known.map((item) => item.id));
  if (owners.size > 1) {
    if (!actor) return null;
    throw new Error("Shop seller identifiers belong to different vendors.");
  }
  let id = known[0]?.id ?? matchedVendorId;
  const domain = row.sellerDomain ?? row.myshopifyDomain;
  if (!id && (row.sellerName || domain)) {
    const website = domain ? "https://" + domain : null;
    const matches = await vendorIdentityMatches(db, {
      website,
      names: row.sellerName ? [row.sellerName] : [],
      ordinaryOnly: true,
    });
    if (matches.length > 1) {
      if (!row.sellerName) return null;
      const used = await q
        .selectDistinct({ vendorId: purchase.vendorId })
        .from(purchase)
        .where(
          and(
            notDeleted(purchase),
            inArray(
              purchase.vendorId,
              matches.map((match) => match.id),
            ),
          ),
        );
      const vendorsWithPurchases = new Set(
        used.flatMap(({ vendorId }) => (vendorId ? [vendorId] : [])),
      );
      const distinct = used.length
        ? await readDistinctVendorPairs(db)
        : new Set<string>();
      id = disambiguateShopSeller(
        row.sellerName,
        matches,
        vendorsWithPurchases,
        distinct,
      )?.id;
    } else {
      id =
        matches[0]?.id ??
        (actor && row.source === "shopify" && row.sellerName
          ? await resolveImportVendor(
              db,
              { name: row.sellerName, website, sender: null, evidence: null },
              actor,
            )
          : undefined);
    }
  }
  if (!id || !actor) return id ?? null;
  const missing = ids.filter(
    (item) =>
      !known.some(
        (held) => held.kind === item.kind && held.value === item.value,
      ),
  );
  if (row.source === "shopify" && missing.length) {
    await ensureExternalSources(db, ["shopify"]);
    await q.insert(entityExternalId).values(
      missing.map((item) => ({
        entityId: id,
        entityKind: "vendor" as const,
        source: "shopify",
        kind: item.kind,
        externalId: item.value,
      })),
    );
    await recordChange(db, { kind: "source", categories: ["vendor"] });
  }
  return id;
}

async function emailPurchase(
  db: Database,
  row: Pick<
    ShopOrderRow,
    "orderStatusToken" | "placedAt" | "total" | "currency"
  >,
  vendorId: VendorId | null,
  member: LedgerPartyId,
) {
  const alias = row.orderStatusToken
    ? await purchaseForOrderAliases(db, [
        {
          source: "shopify",
          kind: "order_status_token",
          value: row.orderStatusToken,
        },
      ])
    : null;
  // A single nearby purchase can belong to a different order. Without a
  // total, leave the lead open for an alias, linked Email or shipment.
  if (
    !alias &&
    (!vendorId || !row.placedAt || row.total === null || row.currency !== "USD")
  )
    return null;
  const day = row.placedAt && householdLocalDate(row.placedAt);
  const matches = await getDb(db)
    .select({ id: purchase.id })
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
        alias
          ? and(
              sql`${purchase.id}=${alias}::uuid`,
              purchaseOwnerMatchesPartySql({
                purchaserOverrideId: purchase.purchaserOverrideId,
                accountPartyId: vendorAccount.ledgerPartyId,
                partyId: sql`${member}::uuid`,
                mode: "allowUnowned",
              }),
            )
          : and(
              vendorId ? eq(purchase.vendorId, vendorId) : undefined,
              // Heuristic vendor/date/total matching requires positive owner evidence.
              purchaseOwnerMatchesPartySql({
                purchaserOverrideId: purchase.purchaserOverrideId,
                accountPartyId: vendorAccount.ledgerPartyId,
                partyId: sql`${member}::uuid`,
                mode: "requireKnownOwner",
              }),
              sql`${purchase.date} BETWEEN ${day}::date - 2 AND ${day}::date + 2`,
              eq(purchase.statedTotal, row.total!),
            ),
      ),
    )
    .limit(2);
  return matches.length === 1 ? matches[0]!.id : null;
}

export async function resolveEmailShopPurchase(
  db: Database,
  row: Pick<
    ShopOrderRow,
    | "source"
    | "displayName"
    | "sellerName"
    | "sellerDomain"
    | "rawPayload"
    | "orderStatusToken"
    | "placedAt"
    | "total"
    | "currency"
  >,
  vendorId: VendorId | null,
  ledgerPartyId: LedgerPartyId,
) {
  return (
    (await emailPurchase(db, row, vendorId, ledgerPartyId)) ??
    (await findPurchaseForShopOrderViaEmails(db, {
      ...row,
      vendorId,
      ledgerPartyId,
    }))
  );
}

/**
 * An active, numbered Purchase with no stated total whose own itemized vendor
 * charges account for all of `total`. One unpriced, planned, reimbursed,
 * refunded or unitemized line leaves its total unproven.
 */
export const linesAccountForTotal = (total: bigint) =>
  and(
    notDeleted(purchase),
    eq(purchase.lifecycleDisposition, "active"),
    isNotNull(purchase.orderId),
    isNull(purchase.statedTotal),
    sql`${total}::bigint > 0`,
    sql`(
      SELECT sum(e."costMinor") = ${total}::bigint AND bool_and(coalesce(
        e."costMinor" IS NOT NULL AND NOT e.future AND e."economicRole" = ${sqlEnumConstant(expenseEconomicRoleSchema, "vendor")}
        AND e."lineBasis" = ${sqlEnumConstant(expenseLineBasisSchema, "item_line")}
        AND (e."costMinor" >= 0 OR e."lineKind" IN (
          ${sqlEnumConstant(expenseLineKindSchema, "discount")},
          ${sqlEnumConstant(expenseLineKindSchema, "other_adjustment")}
        )),
        false
      ))
      FROM "Expense" e
      WHERE e."purchaseId" = ${purchase.id} AND ${notDeleted("e")}
    )`,
  )!;

/** The merchant's own order number, when the Shop payload prints one. */
export const printedNumber = (row: { rawPayload: unknown }) => {
  const payload = z.record(z.string(), z.json()).safeParse(row.rawPayload).data;
  return payload ? shopPrintedOrderNumber(payload) : null;
};

/** Find the legacy Purchase after the caller rules out held order aliases. */
export async function legacyMailPurchase(
  db: Database,
  row: Pick<ShopOrderRow, "shopOrderId" | "placedAt" | "total" | "currency"> & {
    rawPayload: unknown;
  },
  vendorId: VendorId,
  member: LedgerPartyId,
) {
  const queryLegacyCandidates = (...evidencePredicates: SQL[]) =>
    getDb(db)
      .select({ id: purchase.id, orderId: purchase.orderId })
      .from(purchase)
      .leftJoin(
        vendorAccount,
        and(
          eq(vendorAccount.id, purchase.vendorAccountId),
          notDeleted(vendorAccount),
        ),
      )
      .leftJoin(
        entityExternalId,
        and(
          notDeleted(entityExternalId),
          eq(entityExternalId.entityKind, "purchase"),
          eq(entityExternalId.entityId, purchase.id),
          eq(entityExternalId.source, "shopify"),
          eq(entityExternalId.kind, "platform_order_id"),
        ),
      )
      .where(
        and(
          notDeleted(purchase),
          eq(purchase.vendorId, vendorId),
          isNull(entityExternalId.id),
          // Never coalesce unknown owners to the Shop member on heuristic matches.
          purchaseOwnerMatchesPartySql({
            purchaserOverrideId: purchase.purchaserOverrideId,
            accountPartyId: vendorAccount.ledgerPartyId,
            partyId: sql`${member}::uuid`,
            mode: "requireKnownOwner",
          }),
          ...evidencePredicates,
        ),
      )
      .limit(2);

  // The merchant's printed order number is the identity its mail cites; one
  // unbridged Purchase of this Vendor printing it is the same order.
  const printed = printedNumber(row);
  if (printed) {
    const byNumber = await queryLegacyCandidates(
      vendorOrderIdsSql(purchase.orderId, [printed]),
    );
    if (byNumber.length === 1 && byNumber[0]!.orderId)
      return { id: byNumber[0]!.id, orderId: byNumber[0]!.orderId };
    // A printed number vetoes a match to a different numbered purchase.
    return null;
  }
  if (!row.placedAt || row.total === null || row.currency !== "USD")
    return null;
  const day = householdLocalDate(row.placedAt);
  const near = sql`${purchase.date} BETWEEN ${day}::date - 2 AND ${day}::date + 2`;
  const stated = await queryLegacyCandidates(
    isNotNull(purchase.orderId),
    eq(purchase.statedTotal, row.total),
    near,
  );
  const matches = stated.length
    ? stated
    : await queryLegacyCandidates(
        linesAccountForTotal(row.total),
        near,
        notExists(
          getDb(db)
            .select({ id: shopOrder.id })
            .from(shopOrder)
            .where(
              and(
                notDeleted(shopOrder),
                eq(shopOrder.source, "shopify"),
                eq(shopOrder.linkedPurchaseId, purchase.id),
                or(
                  ne(shopOrder.ledgerPartyId, member),
                  ne(shopOrder.shopOrderId, row.shopOrderId),
                ),
              ),
            ),
        ),
      );
  if (matches.length !== 1 || !matches[0]!.orderId) return null;
  return { id: matches[0]!.id, orderId: matches[0]!.orderId };
}

const shopOrderRelinkFields = {
  id: shopOrder.id,
  shopOrderId: shopOrder.shopOrderId,
  shopifyOrderId: shopOrder.shopifyOrderId,
  ledgerPartyId: shopOrder.ledgerPartyId,
  vendorId: shopOrder.vendorId,
  source: shopOrder.source,
  displayName: shopOrder.displayName,
  sellerName: shopOrder.sellerName,
  sellerDomain: shopOrder.sellerDomain,
  myshopifyDomain: shopOrder.myshopifyDomain,
  shopifyShopId: shopOrder.shopifyShopId,
  orderStatusToken: shopOrder.orderStatusToken,
  placedAt: shopOrder.placedAt,
  total: shopOrder.total,
  currency: shopOrder.currency,
  rawPayload: shopOrder.rawPayload,
};

async function resolveShopOrderRelink(
  db: Database,
  order: Pick<ShopOrderRow, keyof typeof shopOrderRelinkFields>,
  readBatch?: () => Promise<ShopOrderBridgeCandidates>,
) {
  if (await shopSellerIdentityConflict(db, order))
    return { purchaseId: null, vendorId: order.vendorId };
  const vendorId =
    order.vendorId ??
    (order.source === "shipment" ? null : await orderVendor(db, order));
  const { ledgerPartyId } = order;
  if (order.source === "email") {
    const purchaseId = await resolveEmailShopPurchase(
      db,
      order,
      vendorId,
      ledgerPartyId,
    );
    if (await shopIdentityConflict(db, order, purchaseId))
      return { purchaseId: null, vendorId };
    if (purchaseId) return { purchaseId, vendorId };
  } else if (order.source !== "shipment") {
    const aliases = shopifyOrderAliases(order);
    const { owner: aliased, conflict } = await shopOrderAliasOwner(db, order);
    if (conflict) return { purchaseId: null, vendorId };
    if (aliased) {
      const [target] = await getDb(db)
        .select({ id: purchase.id })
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
            eq(purchase.id, parseEntityId("purchase", aliased)),
            notDeleted(purchase),
            vendorId ? eq(purchase.vendorId, vendorId) : undefined,
            purchaseOwnerMatchesPartySql({
              purchaserOverrideId: purchase.purchaserOverrideId,
              accountPartyId: vendorAccount.ledgerPartyId,
              partyId: sql`${ledgerPartyId}::uuid`,
              mode: "allowUnowned",
            }),
          ),
        )
        .limit(1);
      // Conflicting alias evidence also vetoes weaker automatic matches.
      return { purchaseId: target?.id ?? null, vendorId };
    }
    if (vendorId) {
      // Only direct-link matches that need no itemization booking.
      // Statement lump matches stay unlinked until intakeShopOrder books
      // and itemizes their lines through bookConnectedOrder.
      const legacy = await legacyMailPurchase(
        db,
        order,
        vendorId,
        ledgerPartyId,
      );
      if (legacy) return { purchaseId: legacy.id, vendorId, aliases };
    }
  }
  const purchaseId = await findPurchaseForShopOrderViaShipment(
    db,
    { id: order.id, ledgerPartyId, vendorId },
    await readBatch?.(),
  );
  return { purchaseId, vendorId };
}

const shopOrderNeedsRelink = () =>
  or(
    isNull(shopOrder.linkedPurchaseId),
    notExists(
      sql`(SELECT 1 FROM "Purchase" p WHERE p.id = ${shopOrder.linkedPurchaseId} AND ${notDeleted("p")})`,
    ),
  );

/**
 * Relink one durable Shop order and return the Purchase newly linked. A
 * caller with verified receipt evidence can require agreement on its Purchase.
 */
export async function relinkUnlinkedShopOrder(
  db: Database,
  shopOrderId: ShopOrderId,
  expectedPurchaseId?: PurchaseId,
): Promise<PurchaseId | null> {
  return withMoneyLock(db, async (tx) => {
    const q = getDb(tx);
    const [order] = await q
      .select(shopOrderRelinkFields)
      .from(shopOrder)
      .where(
        and(
          eq(shopOrder.id, shopOrderId),
          notDeleted(shopOrder),
          shopOrderNeedsRelink(),
        ),
      )
      .limit(1);
    if (!order) return null;
    const { purchaseId, vendorId, aliases } = await resolveShopOrderRelink(
      tx,
      order,
    );
    if (
      !purchaseId ||
      (expectedPurchaseId && purchaseId !== expectedPurchaseId)
    )
      return null;
    const [updated] = await q
      .update(shopOrder)
      .set({ linkedPurchaseId: purchaseId, vendorId })
      .where(
        and(
          eq(shopOrder.id, shopOrderId),
          notDeleted(shopOrder),
          shopOrderNeedsRelink(),
        ),
      )
      .returning({ id: shopOrder.id });
    if (!updated) return null;
    if (aliases) await retainOrderAliases(tx, purchaseId, aliases);
    await recordChange(tx, { kind: "source", categories: ["shopOrder"] });
    return purchaseId;
  });
}

/**
 * Re-evaluate unlinked durable ShopOrder records (including orders whose
 * previous linkedPurchaseId was soft-deleted) against late-arriving Email,
 * Shipment, and bank/Purchase evidence in bounded pages so orders imported
 * before their email, shipment, or statement settlement converge automatically.
 *
 * Returns the cursor to resume after, or null when no orders remain. A page
 * finishes at least one order before it yields to the deadline, so the cursor
 * always advances and null never means "out of time".
 */
function makeRelinkPageHelpers(
  db: Database,
  page: readonly ShopOrderShipmentBridgeInput[],
  claim?: Pick<DirectPageClaim, "deadline">,
) {
  let batch: Promise<ShopOrderBridgeCandidates> | undefined;
  return {
    getBatch: () => batch,
    readBatch: () => (batch ??= readShopOrderBridgeCandidates(db, page)),
    deadlineReached: () =>
      claim !== undefined && Date.now() >= claim.deadline.getTime(),
  };
}

export async function relinkUnlinkedShopOrdersPage(
  db: Database,
  after: ShopOrderId | null,
  claim?: Pick<DirectPageClaim, "deadline">,
  options?: { onLinked?: (count: number) => void },
): Promise<ShopOrderId | null> {
  const size = 25;
  const page = await getDb(db)
    .select(shopOrderRelinkFields)
    .from(shopOrder)
    .where(
      and(
        notDeleted(shopOrder),
        shopOrderNeedsRelink(),
        after ? gt(shopOrder.id, after) : undefined,
      ),
    )
    .orderBy(asc(shopOrder.id))
    .limit(size);

  // Read shipment evidence when the first order needs it. The writer reads
  // current evidence under the money lock before linking any order.
  const { getBatch, readBatch, deadlineReached } = makeRelinkPageHelpers(
    db,
    page,
    claim,
  );
  const cachedMisses: Array<{
    order: ShopOrderShipmentBridgeInput;
    after: ShopOrderId;
  }> = [];

  let lastProcessedId: ShopOrderId | null = null;
  let linkedCount = 0;
  let next = page.length === size ? page.at(-1)!.id : null;
  for (const order of page) {
    if (lastProcessedId && deadlineReached()) {
      next = lastProcessedId;
      break;
    }
    const hadBatch = getBatch() !== undefined;
    const { purchaseId, vendorId } = await resolveShopOrderRelink(
      db,
      order,
      readBatch,
    );
    if (purchaseId) {
      if (await relinkUnlinkedShopOrder(db, order.id)) linkedCount += 1;
    } else if (hadBatch && lastProcessedId) {
      cachedMisses.push({
        order: { id: order.id, ledgerPartyId: order.ledgerPartyId, vendorId },
        after: lastProcessedId,
      });
    }
    lastProcessedId = order.id;
  }

  const loadedBatch = getBatch();
  if (loadedBatch && cachedMisses.length) {
    // Catch evidence that arrived since the first read with one more lookup.
    const initial = await loadedBatch;
    const refreshed = await readShopOrderBridgeCandidates(
      db,
      cachedMisses.map(({ order }) => order),
    );
    for (const { order, after } of cachedMisses) {
      if (!shopOrderBridgeCandidatesChanged(order, initial, refreshed))
        continue;
      // Resume before a changed order if there is no time to recheck it.
      // The order that started the batch already had a fresh read.
      if (deadlineReached()) {
        if (linkedCount > 0) options?.onLinked?.(linkedCount);
        return after;
      }
      const purchaseId = await findPurchaseForShopOrderViaShipment(
        db,
        order,
        refreshed,
      );
      if (purchaseId && (await relinkUnlinkedShopOrder(db, order.id)))
        linkedCount += 1;
    }
  }
  if (linkedCount > 0) options?.onLinked?.(linkedCount);
  return next;
}

type TargetedShopOrderHints = {
  shopOrderIds?: readonly ShopOrderId[];
  purchaseIds?: readonly PurchaseId[];
  vendorIds?: readonly VendorId[];
  orderKeys?: readonly string[];
  trackingNumbers?: readonly string[];
};

/**
 * Targeted equivalent of `relinkUnlinkedShopOrdersPage` for changed ShopOrders,
 * Purchases (including soft-deleted linked Purchases), Vendors, order keys, or
 * tracking numbers. Reuses `resolveShopOrderRelink` and `relinkUnlinkedShopOrder`.
 */
export async function relinkTargetedShopOrders(
  db: Database,
  hints: TargetedShopOrderHints,
  claim?: Pick<DirectPageClaim, "deadline">,
): Promise<{ checked: number; linked: number; incomplete: boolean }> {
  const shopOrderIds = [...new Set(hints.shopOrderIds ?? [])];
  const purchaseIds = [...new Set(hints.purchaseIds ?? [])];
  const vendorIdSet = new Set<VendorId>(hints.vendorIds ?? []);
  const orderKeySet = new Set<string>();
  for (const raw of hints.orderKeys ?? []) {
    const key = normalizeOrderKey(raw);
    if (key) orderKeySet.add(key);
  }
  const trackingKeySet = new Set<string>();
  for (const raw of hints.trackingNumbers ?? []) {
    const key = shipmentTrackingComparisonKey(raw);
    if (key) trackingKeySet.add(key);
  }
  const trackingNumbers = [...trackingKeySet];

  // Expand changed Purchases to their vendorId and orderId so unlinked
  // ShopOrders with matching seller or printed order number are checked too.
  if (purchaseIds.length) {
    const purchaseRows = await getDb(db)
      .select({ vendorId: purchase.vendorId, orderId: purchase.orderId })
      .from(purchase)
      .where(inArray(purchase.id, purchaseIds));
    for (const row of purchaseRows) {
      if (row.vendorId) vendorIdSet.add(row.vendorId);
      if (row.orderId?.trim()) {
        const key = normalizeOrderKey(row.orderId);
        if (key) orderKeySet.add(key);
      }
    }
  }

  const vendorIds = [...vendorIdSet];
  const orderKeys = [...orderKeySet];

  const predicates: SQL[] = [];
  if (shopOrderIds.length) {
    predicates.push(inArray(shopOrder.id, shopOrderIds));
  }
  if (purchaseIds.length) {
    predicates.push(inArray(shopOrder.linkedPurchaseId, purchaseIds));
  }
  if (vendorIds.length) {
    predicates.push(inArray(shopOrder.vendorId, vendorIds));
  }
  if (orderKeys.length) {
    predicates.push(
      sql`(${normalizedOrderIdSql(sql`coalesce(${shopOrder.displayName}, '')`)} = ANY(${textArrayParam(orderKeys)})
        OR ${normalizedOrderIdSql(sql`coalesce(${shopOrder.shopOrderId}, '')`)} = ANY(${textArrayParam(orderKeys)})
        OR ${normalizedOrderIdSql(sql`coalesce(${shopOrder.shopifyOrderId}, '')`)} = ANY(${textArrayParam(orderKeys)})
        OR ${normalizedOrderIdSql(sql`coalesce(${shopOrder.rawPayload}->>'order_number', '')`)} = ANY(${textArrayParam(orderKeys)})
        OR ${normalizedOrderIdSql(sql`coalesce(${shopOrder.rawPayload}->>'order_name', '')`)} = ANY(${textArrayParam(orderKeys)})
        OR ${normalizedOrderIdSql(sql`coalesce(${shopOrder.rawPayload}->>'name', '')`)} = ANY(${textArrayParam(orderKeys)})
        OR ${normalizedOrderIdSql(sql`coalesce(${shopOrder.rawPayload}->>'label', '')`)} = ANY(${textArrayParam(orderKeys)}))`,
    );
  }
  if (trackingNumbers.length) {
    predicates.push(sql`EXISTS (
      SELECT 1
      FROM "ShipmentSourceCapture" ssc
      LEFT JOIN "ShipmentObservationCapture" soc ON soc."captureId" = ssc.id
      LEFT JOIN "ShipmentObservation" so
        ON so."sourceCaptureId" = ssc.id OR so.id = soc."observationId"
      LEFT JOIN "Shipment" s ON s.id = so."shipmentId" AND ${notDeleted("s")}
      WHERE ssc."shopOrderId" = ${shopOrder.id}
        AND (
          ${shipmentTrackingComparisonKeySql(sql`coalesce(ssc.source->>'trackingNumber', '')`)} = ANY(${textArrayParam(trackingNumbers)})
          OR ${shipmentTrackingComparisonKeySql(sql`coalesce(s."trackingNumber", '')`)} = ANY(${textArrayParam(trackingNumbers)})
          OR EXISTS (
            SELECT 1
            FROM jsonb_array_elements(coalesce(s."extraTrackingNumbers", '[]'::jsonb)) AS et(elem)
            WHERE ${shipmentTrackingComparisonKeySql(sql`coalesce(et.elem->>'trackingNumber', '')`)} = ANY(${textArrayParam(trackingNumbers)})
          )
        )
    )`);
  }
  if (!predicates.length) return { checked: 0, linked: 0, incomplete: false };

  const MAX_TARGETED_SHOP_ORDERS = 100;
  const rows = await getDb(db)
    .select(shopOrderRelinkFields)
    .from(shopOrder)
    .where(
      and(notDeleted(shopOrder), shopOrderNeedsRelink(), or(...predicates)),
    )
    .orderBy(asc(shopOrder.id))
    .limit(MAX_TARGETED_SHOP_ORDERS + 1);
  if (!rows.length) return { checked: 0, linked: 0, incomplete: false };
  let incomplete = rows.length > MAX_TARGETED_SHOP_ORDERS;
  const page = rows.slice(0, MAX_TARGETED_SHOP_ORDERS);

  const { readBatch, deadlineReached } = makeRelinkPageHelpers(db, page, claim);
  let linked = 0;
  let checked = 0;
  for (const order of page) {
    if (checked > 0 && deadlineReached()) {
      incomplete = true;
      break;
    }
    checked += 1;
    const { purchaseId } = await resolveShopOrderRelink(db, order, readBatch);
    if (purchaseId) {
      const result = await relinkUnlinkedShopOrder(db, order.id);
      if (result) linked += 1;
    }
  }
  return { checked, linked, incomplete };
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
