import type { VendorId } from "@cubby/schemas/identifiers";
import { and, asc, eq, sql, type SQLWrapper } from "drizzle-orm";

import type { Database, DrizzleTransaction } from "~/server/db";
import { unwrapDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { textArrayParam, uuidArrayParam } from "~/server/db/helpers/query";
import { expense, purchase } from "~/server/db/schema";
import { normalizeOrderKey } from "~/server/domains/purchase-import/policy/order-identity";
import { normalizedOrderIdSql } from "~/server/domains/purchase-import/repo/order-identity-sql";
export {
  canonicalOrderId,
  normalizeOrderKey,
} from "~/server/domains/purchase-import/policy/order-identity";

/** Stored order ids matching any of `orderIds` after `normalizeOrderKey`. */
export const vendorOrderIdsSql = (
  column: SQLWrapper,
  orderIds: readonly string[],
) => {
  const keys = orderIds.map(normalizeOrderKey).filter(Boolean);
  return sql<boolean>`${column} IS NOT NULL
    AND md5(${normalizedOrderIdSql(column)}) = ANY(ARRAY(SELECT md5(k) FROM unnest(${textArrayParam(keys)}) AS keys(k)))
    AND ${normalizedOrderIdSql(column)} = ANY(${textArrayParam(keys)})`;
};

export type VendorOrderOwner =
  | { kind: "none" }
  | { kind: "one"; purchase: typeof purchase.$inferSelect }
  | { kind: "ambiguous"; purchases: (typeof purchase.$inferSelect)[] };

/**
 * The live Purchases of one Vendor that own an order id, compared as
 * `normalizeOrderKey` compares it, so case, label and whitespace variants and
 * stored duplicates are all found. Callers refuse `ambiguous` (ADR 0012);
 * none picks an arbitrary first match.
 */
export async function findVendorOrderOwner(
  db: Database | DrizzleTransaction,
  input: { vendorId: VendorId; orderId: string },
  options: { lock?: "update" | "share" } = {},
): Promise<VendorOrderOwner> {
  const query = unwrapDb(db)
    .select()
    .from(purchase)
    .where(
      and(
        eq(purchase.vendorId, input.vendorId),
        vendorOrderIdsSql(purchase.orderId, [input.orderId]),
        notDeleted(purchase),
      ),
    )
    .orderBy(asc(purchase.id));
  const purchases = await (options.lock ? query.for(options.lock) : query);
  const [first, ...rest] = purchases;
  if (!first) return { kind: "none" };
  return rest.length
    ? { kind: "ambiguous", purchases }
    : { kind: "one", purchase: first };
}

export const vendorOrderOwners = (owner: VendorOrderOwner) =>
  owner.kind === "none"
    ? []
    : owner.kind === "one"
      ? [owner.purchase]
      : owner.purchases;

/**
 * The writer's target for an order id. Several owners resolve only to the
 * reviewed `targetPurchaseId`, and only while no other owner holds lines;
 * prepare and commit share this refusal.
 */
export async function reviewedVendorOrderOwner(
  db: Database | DrizzleTransaction,
  input: { vendorId: VendorId; orderId: string | null },
  targetPurchaseId: string | null | undefined,
) {
  if (!input.orderId) return undefined;
  const owner = await findVendorOrderOwner(db, {
    vendorId: input.vendorId,
    orderId: input.orderId,
  });
  if (owner.kind !== "ambiguous") return vendorOrderOwners(owner)[0];
  const reviewed = owner.purchases.find((row) => row.id === targetPurchaseId);
  if (reviewed) {
    const others = owner.purchases.flatMap((row) =>
      row.id === reviewed.id ? [] : [row.id],
    );
    const [lined] = await unwrapDb(db)
      .select({ id: expense.id })
      .from(expense)
      .where(
        and(
          sql`${expense.purchaseId} = ANY(${uuidArrayParam(others)})`,
          notDeleted(expense),
        ),
      )
      .limit(1);
    if (!lined) return reviewed;
  }
  throw new Error(
    "Several Purchases of this Vendor carry this order ID. Choose a reviewed Purchase or review a source-order merge.",
  );
}

/** The Vendor merge has already resolved every shared booking before moving keys. */
export async function rekeyMergedVendorOrders(
  tx: DrizzleTransaction,
  survivor: string,
  retired: readonly string[],
) {
  if (!retired.length) return;
  const prefixes = retired.map((id) => `order:vendor:${id}:%`);
  const survivingPrefix = `order:vendor:${survivor}:`;
  await tx.execute(sql`
    WITH retired_keys(old_key) AS (
      SELECT "scopeKey" FROM "ScopeState" WHERE "scopeKind" = 'purchaseEvent'
        AND "scopeKey" LIKE ANY (${textArrayParam(prefixes)})
      UNION
      SELECT "scopeKey" FROM "ScopeDirty" WHERE "scopeKind" = 'purchaseEvent'
        AND "scopeKey" LIKE ANY (${textArrayParam(prefixes)})
      UNION
      SELECT "scopeKey" FROM "RecordKey" WHERE "scopeKind" = 'purchaseEvent'
        AND "scopeKey" LIKE ANY (${textArrayParam(prefixes)})
      UNION
      SELECT key FROM "FactKey" WHERE "factKind" = 'orderObservation'
        AND key LIKE ANY (${textArrayParam(prefixes)})
      UNION
      SELECT substr(subject, length('purchaseEvent:') + 1) FROM "Decision"
      WHERE subject LIKE ANY (${textArrayParam(prefixes.map((prefix) => `purchaseEvent:${prefix}`))})
    ), requested AS MATERIALIZED (
      SELECT old_key, ${survivingPrefix} || substr(old_key, length(${survivingPrefix}) + 1) AS tuple_key
      FROM retired_keys
    ), present AS (
      SELECT DISTINCT tuple_key FROM requested r
      WHERE EXISTS (SELECT 1 FROM "ScopeState" s WHERE s."scopeKind" = 'purchaseEvent' AND s."scopeKey" = r.tuple_key)
         OR EXISTS (SELECT 1 FROM "ScopeDirty" d WHERE d."scopeKind" = 'purchaseEvent' AND d."scopeKey" = r.tuple_key)
         OR EXISTS (SELECT 1 FROM "FactKey" f WHERE f.key = r.tuple_key AND f."factKind" = 'orderObservation')
    ), roster AS (
      SELECT old_key, tuple_key FROM requested UNION ALL
      SELECT tuple_key, tuple_key FROM present
    ), mapping AS (
      SELECT old_key, tuple_key, 'keyed' AS mapping_class,
        CASE WHEN count(*) OVER (PARTITION BY tuple_key) > 1
          THEN 'order:occurrence:' || encode(sha256(convert_to(old_key, 'UTF8')), 'hex')
          ELSE tuple_key END AS new_key
      FROM roster
    )
    SELECT cubby_move_order_scope_keys(jsonb_agg(to_jsonb(mapping)), false)
    FROM mapping HAVING count(*) > 0
  `);
}
