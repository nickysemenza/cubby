import { parseEntityId } from "@cubby/schemas/identifiers";
import { sql, type SQL } from "drizzle-orm";

import {
  purchaseHasPrimaryDocumentSql,
  purchaseMissingItemizationSql,
} from "~/domains/purchase/server/repo/purchase-evidence-policy";
import type { Database, DrizzleTransaction } from "~/server/db";
import {
  DERIVED_BROAD_ENTITY_ID,
  derivedWriteOpSchema,
} from "~/server/db/derived-write-schema";
import { unwrapDb } from "~/server/db/helpers/core";
import { actualExpenseSql, notDeleted } from "~/server/db/helpers/predicates";
import { uuidArrayParam } from "~/server/db/helpers/query";
import { sqlEnumConstant } from "~/server/db/sql-enum";
import { derivedSink } from "~/server/generic/derived/repo/compute";

const VENDOR_SNAPSHOT_DIRTY_COMPUTES = sql`
  'sweep:vendor.readSnapshot', 'vendor.readSnapshot',
  'table:Vendor', 'table:Purchase', 'table:Product', 'table:Expense',
  'table:EntityAttachment', 'table:EntityLink', 'table:SourceOrderObservation',
  'table:EmailPurchaseLink', 'table:ProductCategory'
`;

/**
 * Set-based computation of `"VendorReadSnapshot"` rows for a scoped set of
 * live Vendor IDs (or all live Vendors when `vendorIdsSql` is omitted).
 */
function computeVendorReadSnapshotRowsSql(vendorIdsSql?: SQL): SQL {
  const scopeFilter = vendorIdsSql ? sql`AND v.id IN (${vendorIdsSql})` : sql``;
  return sql`
    WITH scoped AS MATERIALIZED (
      SELECT v.id
      FROM "Vendor" v
      WHERE ${notDeleted("v")}
        ${scopeFilter}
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

const DERIVED_BROAD_ENTITY_ID_SQL = sql.raw(
  `'${DERIVED_BROAD_ENTITY_ID}'::uuid`,
);
const DERIVED_DELETE_OP_SQL = sqlEnumConstant(derivedWriteOpSchema, "delete");

// includes-deleted: newly soft-deleted child rows must still mark parent vendor snapshots dirty
const vendorSnapshotDirtySql = (vendorIdSql: SQL): SQL => sql`(
  -- includes-deleted: soft-deleted child rows must still invalidate parent vendor snapshot
  EXISTS (
    SELECT 1 FROM "DerivedDirtyTarget" d
    WHERE d.compute = 'sweep:vendor.readSnapshot'
      OR (
        d."entityId" = ${DERIVED_BROAD_ENTITY_ID_SQL}
        AND d.compute IN (${VENDOR_SNAPSHOT_DIRTY_COMPUTES})
      )
      OR (
        d.compute IN ('table:Vendor', 'vendor.readSnapshot')
        AND d."entityId" = ${vendorIdSql}
      )
      OR (
        d.compute = 'table:Purchase'
        AND (
          -- includes-deleted: soft-deleted purchase still dirties its vendor snapshot
          EXISTS (
            SELECT 1 FROM "Purchase" p
            WHERE p.id = d."entityId" AND p."vendorId" = ${vendorIdSql}
          )
          OR coalesce(d.previous->'vendorId', '[]'::jsonb) ? (${vendorIdSql})::text
          OR d.op = ${DERIVED_DELETE_OP_SQL}
        )
      )
      OR (
        d.compute = 'table:Product'
        AND (
          -- includes-deleted: soft-deleted product still dirties its brand snapshot
          EXISTS (
            SELECT 1 FROM "Product" p
            WHERE p.id = d."entityId" AND p."brandId" = ${vendorIdSql}
          )
          OR coalesce(d.previous->'brandId', '[]'::jsonb) ? (${vendorIdSql})::text
          OR d.op = ${DERIVED_DELETE_OP_SQL}
        )
      )
      OR (
        d.compute = 'table:Expense'
        AND (
          -- includes-deleted: soft-deleted expense still dirties its brand snapshot
          EXISTS (
            SELECT 1 FROM "Expense" e
            JOIN "Product" p ON p.id = e."productId"
            WHERE e.id = d."entityId" AND p."brandId" = ${vendorIdSql}
          )
          OR (
            d.previous ? 'productId'
            -- includes-deleted: prior product may also be soft-deleted
            AND EXISTS (
              SELECT 1 FROM "Product" p
              WHERE p."brandId" = ${vendorIdSql}
                AND coalesce(d.previous->'productId', '[]'::jsonb) ? p.id::text
            )
          )
          OR d.op = ${DERIVED_DELETE_OP_SQL}
        )
      )
      OR (
        d.compute = 'table:EmailPurchaseLink'
        AND (
          -- includes-deleted: soft-deleted purchase link still dirties its vendor snapshot
          EXISTS (
            SELECT 1 FROM "EmailPurchaseLink" epl
            JOIN "Purchase" p ON p.id = epl."purchaseId"
            WHERE epl.id = d."entityId" AND p."vendorId" = ${vendorIdSql}
          )
          OR d.op = ${DERIVED_DELETE_OP_SQL}
        )
      )
      OR (
        d.compute = 'table:SourceOrderObservation'
        AND (
          -- includes-deleted: soft-deleted purchase observation still dirties its vendor snapshot
          EXISTS (
            SELECT 1 FROM "SourceOrderObservation" soo
            JOIN "Purchase" p ON p.id = soo."purchaseId"
            WHERE soo.id = d."entityId" AND p."vendorId" = ${vendorIdSql}
          )
          OR d.op = ${DERIVED_DELETE_OP_SQL}
        )
      )
      OR (
        d.compute = 'table:EntityAttachment'
        AND (
          -- includes-deleted: soft-deleted attachment still dirties its vendor snapshot
          EXISTS (
            SELECT 1 FROM "EntityAttachment" ea
            JOIN "Purchase" p ON p.id = ea."entityId"
            WHERE ea.id = d."entityId" AND p."vendorId" = ${vendorIdSql}
          )
          OR d.op = ${DERIVED_DELETE_OP_SQL}
        )
      )
      OR (
        d.compute = 'table:EntityLink'
        AND (
          -- includes-deleted: soft-deleted link still dirties its vendor snapshot
          EXISTS (
            SELECT 1 FROM "EntityLink" el
            JOIN "Purchase" p ON (p.id = el."fromEntityId" OR p.id = el."toEntityId")
            WHERE el.id = d."entityId" AND p."vendorId" = ${vendorIdSql}
          )
          OR d.op = ${DERIVED_DELETE_OP_SQL}
        )
      )
      OR (
        d.compute = 'table:ProductCategory'
        -- includes-deleted: category changes dirty any linked brand product
        AND EXISTS (
          SELECT 1 FROM "Product" p
          WHERE p."brandId" = ${vendorIdSql} AND p."categoryId" = d."entityId"
        )
      )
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
