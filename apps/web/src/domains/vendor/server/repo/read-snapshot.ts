import { entitySchema } from "@cubby/schemas/entity";
import { parseEntityId } from "@cubby/schemas/identifiers";
import { sql, type SQL } from "drizzle-orm";

import {
  purchaseHasPrimaryDocumentSql,
  purchaseMissingItemizationSql,
} from "~/domains/purchase/server/repo/purchase-evidence-policy";
import type { Database, DrizzleTransaction } from "~/server/db";
import { DERIVED_BROAD_ENTITY_ID } from "~/server/db/derived-write-schema";
import { unwrapDb } from "~/server/db/helpers/core";
import { actualExpenseSql, notDeleted } from "~/server/db/helpers/predicates";
import { uuidArrayParam } from "~/server/db/helpers/query";
import { sqlEnumConstant } from "~/server/db/sql-enum";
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

const DIRTY_VENDOR_LIVE_OVERLAY_LIMIT = 250;
const DIRTY_VENDOR_LIVE_OVERLAY_LIMIT_SQL = sql.raw(
  String(DIRTY_VENDOR_LIVE_OVERLAY_LIMIT),
);
const DIRTY_VENDOR_LIVE_OVERLAY_PROBE_LIMIT_SQL = sql.raw(
  String(DIRTY_VENDOR_LIVE_OVERLAY_LIMIT + 1),
);
const DERIVED_BROAD_ENTITY_ID_SQL = sql.raw(
  `'${DERIVED_BROAD_ENTITY_ID}'::uuid`,
);
const UUID_TEXT_REGEX_SQL = sql.raw(
  "'^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'",
);

/**
 * Bounded set of Vendor IDs invalidated by narrow pending child writes in
 * `"DerivedDirtyTarget"`, covering current foreign keys (including soft-deleted
 * rows) and pre-write `previous` foreign keys (reassignments and hard deletes).
 * Evaluated once per query as an uncorrelated InitPlan.
 */
// includes-deleted: soft-deleted child rows must still invalidate parent vendor snapshot
const narrowDirtyChildVendorIdsSql = (): SQL => sql`
  WITH child_targets AS MATERIALIZED (
    SELECT c.compute, t."entityId", t.previous
    FROM (VALUES
      ('table:Purchase'),
      ('table:Product'),
      ('table:Expense'),
      ('table:EntityAttachment'),
      ('table:EntityLink'),
      ('table:SourceOrderObservation'),
      ('table:EmailPurchaseLink')
    ) AS c(compute)
    CROSS JOIN LATERAL (
      SELECT d."entityId", d.previous
      FROM "DerivedDirtyTarget" d
      WHERE d.compute = c.compute
        AND d."entityId" <> ${DERIVED_BROAD_ENTITY_ID_SQL}
      LIMIT ${DIRTY_VENDOR_LIVE_OVERLAY_PROBE_LIMIT_SQL}
    ) t
  ), narrow_dirty AS MATERIALIZED (
    SELECT ct.compute, ct."entityId", ct.previous
    FROM child_targets ct
    WHERE ct.compute IN (
      SELECT compute
      FROM child_targets
      GROUP BY compute
      HAVING count(*) <= ${DIRTY_VENDOR_LIVE_OVERLAY_LIMIT_SQL}
    )
  ), resolved_ids AS MATERIALIZED (
    (
      SELECT p."vendorId" AS id
      FROM narrow_dirty d
      JOIN "Purchase" p ON p.id = d."entityId"
      WHERE d.compute = 'table:Purchase' AND p."vendorId" IS NOT NULL
      UNION
      SELECT NULLIF(val, '')::uuid AS id
      FROM (
        SELECT DISTINCT d.previous->'vendorId' AS vals
        FROM narrow_dirty d
        WHERE d.compute = 'table:Purchase'
          AND jsonb_typeof(d.previous->'vendorId') = 'array'
      ) prev
      CROSS JOIN LATERAL jsonb_array_elements_text(prev.vals) AS val
      WHERE val ~* ${UUID_TEXT_REGEX_SQL}
      UNION
      SELECT p."brandId" AS id
      FROM narrow_dirty d
      JOIN "Product" p ON p.id = d."entityId"
      WHERE d.compute = 'table:Product' AND p."brandId" IS NOT NULL
      UNION
      SELECT NULLIF(val, '')::uuid AS id
      FROM (
        SELECT DISTINCT d.previous->'brandId' AS vals
        FROM narrow_dirty d
        WHERE d.compute = 'table:Product'
          AND jsonb_typeof(d.previous->'brandId') = 'array'
      ) prev
      CROSS JOIN LATERAL jsonb_array_elements_text(prev.vals) AS val
      WHERE val ~* ${UUID_TEXT_REGEX_SQL}
      UNION
      SELECT p."brandId" AS id
      FROM narrow_dirty d
      JOIN "Expense" e ON e.id = d."entityId"
      JOIN "Product" p ON p.id = e."productId"
      WHERE d.compute = 'table:Expense' AND p."brandId" IS NOT NULL
      UNION
      SELECT pur."vendorId" AS id
      FROM narrow_dirty d
      JOIN "Expense" e ON e.id = d."entityId"
      JOIN "Purchase" pur ON pur.id = e."purchaseId"
      WHERE d.compute = 'table:Expense' AND pur."vendorId" IS NOT NULL
      UNION
      SELECT p."brandId" AS id
      FROM (
        SELECT DISTINCT d.previous->'productId' AS vals
        FROM narrow_dirty d
        WHERE d.compute = 'table:Expense'
          AND jsonb_typeof(d.previous->'productId') = 'array'
      ) prev
      CROSS JOIN LATERAL jsonb_array_elements_text(prev.vals) AS prior(id)
      JOIN "Product" p ON p.id = CASE
        WHEN prior.id ~* ${UUID_TEXT_REGEX_SQL}
        THEN prior.id::uuid END
      WHERE p."brandId" IS NOT NULL
      UNION
      SELECT p."vendorId" AS id
      FROM narrow_dirty d
      JOIN "EntityAttachment" ea ON ea.id = d."entityId"
      JOIN "Purchase" p ON p.id = ea."entityId"
      WHERE d.compute = 'table:EntityAttachment'
        AND ea."entityKind" = ${sqlEnumConstant(entitySchema, entitySchema.enum.purchase)}
        AND p."vendorId" IS NOT NULL
      UNION
      SELECT p."vendorId" AS id
      FROM (
        SELECT DISTINCT d.previous->'entityId' AS vals
        FROM narrow_dirty d
        WHERE d.compute = 'table:EntityAttachment'
          AND jsonb_typeof(d.previous->'entityId') = 'array'
      ) prev
      CROSS JOIN LATERAL jsonb_array_elements_text(prev.vals) AS prior(id)
      JOIN "Purchase" p ON p.id = CASE
        WHEN prior.id ~* ${UUID_TEXT_REGEX_SQL}
        THEN prior.id::uuid END
      WHERE p."vendorId" IS NOT NULL
      UNION
      SELECT p."vendorId" AS id
      FROM narrow_dirty d
      JOIN "EntityLink" el ON el.id = d."entityId"
      JOIN "Purchase" p ON p.id = el."fromEntityId"
      WHERE d.compute = 'table:EntityLink'
        AND el.kind = 'purchaseProduct'
        AND p."vendorId" IS NOT NULL
      UNION
      SELECT p."vendorId" AS id
      FROM (
        SELECT DISTINCT d.previous->'fromEntityId' AS vals
        FROM narrow_dirty d
        WHERE d.compute = 'table:EntityLink'
          AND jsonb_typeof(d.previous->'fromEntityId') = 'array'
      ) prev
      CROSS JOIN LATERAL jsonb_array_elements_text(prev.vals) AS prior(id)
      JOIN "Purchase" p ON p.id = CASE
        WHEN prior.id ~* ${UUID_TEXT_REGEX_SQL}
        THEN prior.id::uuid END
      WHERE p."vendorId" IS NOT NULL
      UNION
      SELECT p."vendorId" AS id
      FROM narrow_dirty d
      JOIN "SourceOrderObservation" o ON o.id = d."entityId"
      JOIN "Purchase" p ON p.id = o."purchaseId"
      WHERE d.compute = 'table:SourceOrderObservation'
        AND p."vendorId" IS NOT NULL
      UNION
      SELECT p."vendorId" AS id
      FROM narrow_dirty d
      JOIN "EmailPurchaseLink" epl ON epl.id = d."entityId"
      JOIN "Purchase" p ON p.id = epl."purchaseId"
      WHERE d.compute = 'table:EmailPurchaseLink'
        AND p."vendorId" IS NOT NULL
      UNION
      SELECT p."vendorId" AS id
      FROM (
        SELECT DISTINCT d.previous->'purchaseId' AS vals
        FROM narrow_dirty d
        WHERE d.compute IN (
          'table:Expense',
          'table:SourceOrderObservation',
          'table:EmailPurchaseLink'
        )
          AND jsonb_typeof(d.previous->'purchaseId') = 'array'
      ) prev
      CROSS JOIN LATERAL jsonb_array_elements_text(prev.vals) AS prior(id)
      JOIN "Purchase" p ON p.id = CASE
        WHEN prior.id ~* ${UUID_TEXT_REGEX_SQL}
        THEN prior.id::uuid END
      WHERE p."vendorId" IS NOT NULL
    )
    LIMIT ${DIRTY_VENDOR_LIVE_OVERLAY_PROBE_LIMIT_SQL}
  )
  SELECT id
  FROM resolved_ids
  WHERE (SELECT count(*) <= ${DIRTY_VENDOR_LIVE_OVERLAY_LIMIT_SQL} FROM resolved_ids)
`;

/**
 * Bounded per-row dirty predicate scoped to `vendorIdSql`:
 * 1. Direct O(1) PK probe on `"DerivedDirtyTarget"` for `table:Vendor` /
 *    `vendor.readSnapshot` (never suppressed by child queue traffic).
 * 2. Uncorrelated InitPlan `ARRAY(...)` over `narrowDirtyChildVendorIdsSql()`,
 *    covering narrow child mutations, reassignments, and hard deletes.
 * Broad/sweep markers, category-wide mutations, and bulk child queues above
 * `DIRTY_VENDOR_LIVE_OVERLAY_LIMIT` intentionally serve the last good stored
 * snapshot while background drain/sweeps catch up.
 */
const vendorSnapshotDirtySql = (vendorIdSql: SQL): SQL => sql`(
  EXISTS (
    SELECT 1 FROM "DerivedDirtyTarget" d
    WHERE d.compute IN ('table:Vendor', 'vendor.readSnapshot')
      AND d."entityId" = ${vendorIdSql}
  )
  OR ${vendorIdSql} = ANY (ARRAY(${narrowDirtyChildVendorIdsSql()}))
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
