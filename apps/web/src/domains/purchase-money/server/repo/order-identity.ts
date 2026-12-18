import { parseEntityId, type VendorId } from "@cubby/schemas/identifiers";
import { and, asc, between, eq, sql, type SQLWrapper } from "drizzle-orm";

import {
  normalizeOrderKey,
  RECEIPT_DAYS,
  resolvePurchaseOwner,
  type PurchaseOwnerRequest,
} from "~/domains/purchase-money/server/policy/order-identity";
import { normalizedOrderIdSql } from "~/domains/purchase-money/server/repo/order-identity-sql";
import {
  orderObservationKeysLikeSql,
  orderObservationNamesKeySql,
} from "~/domains/purchase-money/server/repo/order-observation-keys";
import { shiftPlainDate } from "~/lib/household-date";
import type { Database, DrizzleTransaction } from "~/server/db";
import { unwrapDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { textArrayParam, uuidArrayParam } from "~/server/db/helpers/query";
import { expense, purchase, vendorAccount } from "~/server/db/schema";

export {
  canonicalOrderId,
  normalizeOrderKey,
} from "~/domains/purchase-money/server/policy/order-identity";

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
  const purchases = options.lock ? await query.for(options.lock) : await query;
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

/** Commit callers run under the household money lock. Prepare reads the same proof. */
export async function purchaseOwnerFor(
  db: Database | DrizzleTransaction,
  request: PurchaseOwnerRequest,
) {
  const query = unwrapDb(db);
  const orderId = request.orderId;
  const owners = orderId
    ? vendorOrderOwners(
        await findVendorOrderOwner(db, { vendorId: request.vendorId, orderId }),
      )
    : [];
  const explicit =
    request.explicit && !owners.some((row) => row.id === request.explicit)
      ? (
          await query
            .select()
            .from(purchase)
            .where(
              and(
                eq(purchase.id, parseEntityId("purchase", request.explicit)),
                notDeleted(purchase),
              ),
            )
            .limit(1)
        )[0]
      : undefined;
  const purchases = explicit ? [...owners, explicit] : owners;
  const target =
    purchases.find((row) => row.id === request.explicit) ?? owners[0];
  const account =
    request.partyId && target?.vendorAccountId && !target.purchaserOverrideId
      ? (
          await query
            .select({ party: vendorAccount.ledgerPartyId })
            .from(vendorAccount)
            .where(
              and(
                eq(vendorAccount.id, target.vendorAccountId),
                notDeleted(vendorAccount),
              ),
            )
            .limit(1)
        )[0]
      : undefined;
  const competing = owners.filter((row) => row.id !== request.explicit);
  const lined =
    request.explicit && owners.length > 1
      ? await query
          .select({ purchaseId: expense.purchaseId })
          .from(expense)
          .where(
            and(
              sql`${expense.purchaseId} = ANY(${uuidArrayParam(competing.map((row) => row.id))})`,
              notDeleted(expense),
            ),
          )
      : [];
  const idless =
    !orderId &&
    request.date &&
    request.amountMinor != null &&
    request.explicit == null
      ? await query
          .select({ shortcode: purchase.shortcode })
          .from(purchase)
          .where(
            and(
              eq(purchase.vendorId, request.vendorId),
              notDeleted(purchase),
              between(
                purchase.date,
                shiftPlainDate(request.date, -RECEIPT_DAYS),
                shiftPlainDate(request.date, RECEIPT_DAYS),
              ),
              sql`coalesce(${purchase.statedTotal}, (
            SELECT sum(${expense.cost}) FROM ${expense}
            WHERE ${expense.purchaseId} = ${purchase.id} AND ${notDeleted(expense)}
          )) = ${request.amountMinor}`,
            ),
          )
          .orderBy(asc(purchase.shortcode))
      : [];
  return resolvePurchaseOwner(request, {
    purchases,
    idless: idless.map((row) => row.shortcode),
    partyOf: (row) => row.purchaserOverrideId ?? account?.party,
    hasLiveExpense: (row) => lined.some((line) => line.purchaseId === row.id),
  });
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
      SELECT key FROM ${orderObservationKeysLikeSql(prefixes)} observed
      UNION
      SELECT substr(subject, length('purchaseEvent:') + 1) FROM "Decision"
      WHERE subject LIKE ANY (${textArrayParam(prefixes.map((prefix) => `purchaseEvent:${prefix}`))})
    ), requested AS MATERIALIZED (
      SELECT old_key, ${survivingPrefix} || substr(old_key, length(${survivingPrefix}) + 1) AS tuple_key
      FROM retired_keys
    ), present AS (
      SELECT DISTINCT tuple_key FROM requested r
      WHERE ${orderObservationNamesKeySql(sql`r.tuple_key`)}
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
    SELECT cubby_move_order_scope_keys(jsonb_agg(to_jsonb(mapping)))
    FROM mapping HAVING count(*) > 0
  `);
}
