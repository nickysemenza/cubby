import { parseEntityId } from "@cubby/schemas/identifiers";
import { sql, type SQL } from "drizzle-orm";

import {
  purchaseHasPrimaryDocumentSql,
  purchaseMissingItemizationSql,
} from "~/domains/purchase/server/repo/purchase-evidence-policy";
import type { Database, DrizzleTransaction } from "~/server/db";
import { unwrapDb } from "~/server/db/helpers/core";
import { actualExpenseSql, notDeleted } from "~/server/db/helpers/predicates";
import { uuidArrayParam } from "~/server/db/helpers/query";
import { derivedSink } from "~/server/generic/derived/repo/compute";

/**
 * Set-based computation of `"VendorReadSnapshot"` rows for a scoped set of
 * live Vendor IDs.
 */
function computeVendorReadSnapshotRowsSql(vendorIdsSql: SQL): SQL {
  return sql`
    WITH scoped AS MATERIALIZED (
      SELECT v.id
      FROM "Vendor" v
      WHERE ${notDeleted("v")}
        AND v.id IN (${vendorIdsSql})
    ),
    brand_products AS MATERIALIZED (
      SELECT
        p.id AS product_id,
        p."brandId" AS vendor_id,
        pc.id AS category_id
      FROM scoped s
      JOIN "Product" p
        ON p."brandId" = s.id AND ${notDeleted("p")}
      LEFT JOIN "ProductCategory" pc
        ON pc.id = p."categoryId" AND ${notDeleted("pc")}
    ),
    brand_product_expenses AS (
      SELECT
        bp.vendor_id,
        bp.product_id,
        coalesce(sum(e."costMinor") FILTER (WHERE ${sql.raw(actualExpenseSql("e"))}), 0)::bigint AS spend_cents
      FROM brand_products bp
      JOIN "Expense" e
        ON e."productId" = bp.product_id AND ${notDeleted("e")}
      JOIN "Purchase" pur
        ON pur.id = e."purchaseId" AND ${notDeleted("pur")}
      GROUP BY bp.vendor_id, bp.product_id
    ),
    brand_cat_agg AS (
      SELECT
        vendor_id,
        count(DISTINCT category_id)::int AS "brandCategoryCount"
      FROM brand_products
      GROUP BY vendor_id
    ),
    brand_spend_agg AS (
      SELECT
        vendor_id,
        coalesce(sum(spend_cents), 0)::bigint AS "brandSpendCents",
        count(*)::int AS "purchasedBrandProductCount"
      FROM brand_product_expenses
      GROUP BY vendor_id
    ),
    purchase_agg AS (
      SELECT
        vp."vendorId" AS vendor_id,
        count(*) FILTER (WHERE ${purchaseHasPrimaryDocumentSql("vp")})::int AS "documentedPurchaseCount",
        count(*) FILTER (WHERE ${purchaseMissingItemizationSql("vp")})::int AS "missingItemizationCount",
        max(vp.date)::text AS "latestPurchaseDate"
      FROM scoped s
      JOIN "Purchase" vp
        ON vp."vendorId" = s.id AND ${notDeleted("vp")}
      GROUP BY vp."vendorId"
    )
    SELECT
      s.id AS "vendorId",
      coalesce(bsa."brandSpendCents", 0)::bigint AS "brandSpendCents",
      coalesce(bca."brandCategoryCount", 0)::int AS "brandCategoryCount",
      coalesce(bsa."purchasedBrandProductCount", 0)::int AS "purchasedBrandProductCount",
      coalesce(pa."documentedPurchaseCount", 0)::int AS "documentedPurchaseCount",
      coalesce(pa."missingItemizationCount", 0)::int AS "missingItemizationCount",
      pa."latestPurchaseDate"
    FROM scoped s
    LEFT JOIN brand_cat_agg bca ON bca.vendor_id = s.id
    LEFT JOIN brand_spend_agg bsa ON bsa.vendor_id = s.id
    LEFT JOIN purchase_agg pa ON pa.vendor_id = s.id
  `;
}

export async function refreshVendorReadSnapshots(
  db: Database | DrizzleTransaction,
  vendorIds: readonly string[],
): Promise<void> {
  const uniqueIds = [...new Set(vendorIds)].map((id) =>
    parseEntityId("vendor", id),
  );
  if (uniqueIds.length === 0) return;

  const q = unwrapDb(db);
  await q.execute(sql`
    DELETE FROM "VendorReadSnapshot" vrs
    WHERE vrs."vendorId" = ANY(${uuidArrayParam(uniqueIds)})
      AND NOT EXISTS (
        SELECT 1 FROM "Vendor" v
        WHERE v.id = vrs."vendorId" AND ${notDeleted("v")}
      )
  `);

  await q.execute(sql`
    INSERT INTO "VendorReadSnapshot" (
      "vendorId",
      "brandSpendCents",
      "brandCategoryCount",
      "purchasedBrandProductCount",
      "documentedPurchaseCount",
      "missingItemizationCount",
      "latestPurchaseDate",
      "updatedAt"
    )
    SELECT
      r."vendorId",
      r."brandSpendCents",
      r."brandCategoryCount",
      r."purchasedBrandProductCount",
      r."documentedPurchaseCount",
      r."missingItemizationCount",
      r."latestPurchaseDate",
      now()
    FROM (${computeVendorReadSnapshotRowsSql(sql`SELECT unnest(${uuidArrayParam(uniqueIds)})`)}) r
    ON CONFLICT ("vendorId") DO UPDATE SET
      "brandSpendCents" = EXCLUDED."brandSpendCents",
      "brandCategoryCount" = EXCLUDED."brandCategoryCount",
      "purchasedBrandProductCount" = EXCLUDED."purchasedBrandProductCount",
      "documentedPurchaseCount" = EXCLUDED."documentedPurchaseCount",
      "missingItemizationCount" = EXCLUDED."missingItemizationCount",
      "latestPurchaseDate" = EXCLUDED."latestPurchaseDate",
      "updatedAt" = EXCLUDED."updatedAt"
  `);
}

export const vendorReadSnapshotSink = derivedSink({
  preparationBatchSize: 200,
  prepare: async (_db, ids) => ids,
  publish: async (tx, ids) => {
    await refreshVendorReadSnapshots(tx, ids);
  },
});

/**
 * Bounded per-row dirty predicate scoped strictly to `vendorIdSql`, probing
 * `"DerivedDirtyTarget"` by its `(compute, entityId)` primary key for direct
 * Vendor, Purchase, and brand Product writes. Broad/sweep markers, unrelated
 * delete ops, and 2-hop child mutations intentionally serve the last good
 * stored snapshot while background drain/sweeps catch up.
 */
// includes-deleted: soft-deleted child rows must still invalidate parent vendor snapshot
const vendorSnapshotDirtySql = (vendorIdSql: SQL): SQL => sql`(
  EXISTS (
    SELECT 1 FROM "DerivedDirtyTarget" d
    WHERE d.compute IN ('table:Vendor', 'vendor.readSnapshot')
      AND d."entityId" = ${vendorIdSql}
  )
  -- includes-deleted: soft-deleted purchase still dirties its vendor snapshot
  OR EXISTS (
    SELECT 1 FROM "Purchase" p
    JOIN "DerivedDirtyTarget" d
      ON d.compute = 'table:Purchase' AND d."entityId" = p.id
    WHERE p."vendorId" = ${vendorIdSql}
  )
  -- includes-deleted: soft-deleted product still dirties its brand snapshot
  OR EXISTS (
    SELECT 1 FROM "Product" p
    JOIN "DerivedDirtyTarget" d
      ON d.compute = 'table:Product' AND d."entityId" = p.id
    WHERE p."brandId" = ${vendorIdSql}
  )
)`;

/**
 * Reads a column from `"VendorReadSnapshot"` when materialized and clean,
 * falling back to `liveExpr` for dirty or un-materialized rows.
 */
export const vendorSnapshotOrLiveSql = (
  vendorIdSql: SQL,
  snapshotExpr: SQL,
  liveExpr: SQL,
): SQL => sql`CASE
  WHEN EXISTS (
    SELECT 1 FROM "VendorReadSnapshot" vrs WHERE vrs."vendorId" = ${vendorIdSql}
  ) AND NOT ${vendorSnapshotDirtySql(vendorIdSql)}
  THEN (SELECT ${snapshotExpr} FROM "VendorReadSnapshot" vrs WHERE vrs."vendorId" = ${vendorIdSql})
  ELSE (${liveExpr})
END`;
