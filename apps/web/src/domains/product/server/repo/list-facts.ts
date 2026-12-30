import { entitySchema } from "@cubby/schemas/entity";
import { GTIN_KIND, GTIN_SOURCE } from "@cubby/schemas/external-id";
import { parseEntityId } from "@cubby/schemas/identifiers";
import { productQuantityVarianceState } from "@cubby/schemas/product-fields";
import { purchaseLifecycleDisposition } from "@cubby/schemas/purchase-fields";
import { sql, type SQL } from "drizzle-orm";

import { quantityVarianceSql } from "~/domains/product/server/repo/quantity-ledger";
import type { Database, DrizzleTransaction } from "~/server/db";
import { expenseAcquisitionSql } from "~/server/db/computed/expense-aggregate-sql";
import { DERIVED_BROAD_ENTITY_ID } from "~/server/db/derived-write-schema";
import { unwrapDb } from "~/server/db/helpers/core";
import { actualExpenseSql, notDeleted } from "~/server/db/helpers/predicates";
import { uuidArrayParam } from "~/server/db/helpers/query";
import { sqlEnumConstant } from "~/server/db/sql-enum";
import { derivedSink } from "~/server/generic/derived/repo/compute";

/**
 * Set-based computation of the list-fact columns on `"ProductReadSnapshot"`
 * for a scoped set of live Product IDs (or all live Products when omitted).
 */
function computeProductListFactsRowsSql(productIdsSql?: SQL): SQL {
  const scopeFilter = productIdsSql
    ? sql`AND p.id IN (${productIdsSql})`
    : sql``;
  return sql`
    WITH scoped AS MATERIALIZED (
      SELECT p.id, p."expectedQuantity"
      FROM "Product" p
      WHERE ${notDeleted("p")}
        ${scopeFilter}
    ),
    expense_agg AS (
      SELECT
        e."productId" AS product_id,
        coalesce(sum(e."costMinor"), 0)::bigint AS "expenseTotalCents",
        count(*)::int AS "expenseCount",
        max(COALESCE(pur.date, e.date)) FILTER (
          WHERE (pur.id IS NULL OR pur."lifecycleDisposition" <> ${purchaseLifecycleDisposition.enum.cancelled})
            AND ${sql.raw(actualExpenseSql("e"))}
            AND ${sql.raw(expenseAcquisitionSql("e"))}
        )::text AS "latestPurchaseDate"
      FROM scoped s
      JOIN "Expense" e
        ON e."productId" = s.id AND ${notDeleted("e")}
      LEFT JOIN "Purchase" pur
        ON pur.id = e."purchaseId" AND ${notDeleted("pur")}
      GROUP BY e."productId"
    ),
    gtin_agg AS (
      SELECT DISTINCT ON (pei."entityId")
        pei."entityId" AS product_id,
        pei."externalId" AS "primaryGtin"
      FROM scoped s
      JOIN "EntityExternalId" pei
        ON pei."entityId" = s.id
        AND (pei."source" = ${GTIN_SOURCE} OR pei."kind" = ${GTIN_KIND})
        AND ${notDeleted("pei")}
      ORDER BY pei."entityId", (pei."source" = ${GTIN_SOURCE}) DESC, pei."isPrimary" DESC, pei."createdAt", pei.id
    ),
    location_agg AS (
      SELECT
        ie."productId" AS product_id,
        min(l.name) AS "locationName",
        true AS has_inventory
      FROM scoped s
      JOIN "InventoryEntry" ie
        ON ie."productId" = s.id AND ${notDeleted("ie")}
      JOIN "Location" l
        ON l.id = ie."locationId" AND ${notDeleted("l")}
      GROUP BY ie."productId"
    ),
    location_instance AS (
      SELECT DISTINCT l."productId" AS product_id
      FROM scoped s
      JOIN "Location" l
        ON l."productId" = s.id AND ${notDeleted("l")}
    ),
    component_agg AS (
      SELECT
        el."fromEntityId" AS product_id,
        count(*)::int AS "componentCount"
      FROM scoped s
      JOIN "EntityLink" el
        ON el."fromEntityId" = s.id
        AND el.kind = 'productComponent'
        AND ${notDeleted("el")}
      GROUP BY el."fromEntityId"
    )
    SELECT
      s.id AS "entityId",
      coalesce(ea."expenseTotalCents", 0)::bigint AS "expenseTotalCents",
      coalesce(ea."expenseCount", 0)::int AS "expenseCount",
      ga."primaryGtin",
      la."locationName",
      ea."latestPurchaseDate",
      CASE
        WHEN (la.has_inventory IS TRUE OR li.product_id IS NOT NULL)
          AND coalesce(ea."expenseCount", 0) > 0
        THEN CASE (${sql.raw(quantityVarianceSql("s"))}) = 0
          WHEN true THEN ${productQuantityVarianceState.enum.matched}::text
          WHEN false THEN ${productQuantityVarianceState.enum.mismatched}::text
        END
      END AS "quantityVarianceState",
      coalesce(ca."componentCount", 0)::int AS "componentCount"
    FROM scoped s
    LEFT JOIN expense_agg ea ON ea.product_id = s.id
    LEFT JOIN gtin_agg ga ON ga.product_id = s.id
    LEFT JOIN location_agg la ON la.product_id = s.id
    LEFT JOIN location_instance li ON li.product_id = s.id
    LEFT JOIN component_agg ca ON ca.product_id = s.id
  `;
}

export async function refreshProductListFacts(
  db: Database | DrizzleTransaction,
  productIds: readonly string[],
): Promise<void> {
  const uniqueIds = [...new Set(productIds)].map((id) =>
    parseEntityId("product", id),
  );
  if (uniqueIds.length === 0) return;

  const q = unwrapDb(db);
  await q.execute(sql`
    UPDATE "ProductReadSnapshot" prs
    SET
      "expenseTotalCents" = NULL,
      "expenseCount" = 0,
      "primaryGtin" = NULL,
      "locationName" = NULL,
      "latestPurchaseDate" = NULL,
      "quantityVarianceState" = NULL,
      "componentCount" = 0,
      "listFactsComputedAt" = NULL
    WHERE prs."entityId" = ANY(${uuidArrayParam(uniqueIds)})
      AND NOT EXISTS (
        SELECT 1 FROM "Product" p
        WHERE p.id = prs."entityId" AND ${notDeleted("p")}
      )
  `);

  await q.execute(sql`
    INSERT INTO "ProductReadSnapshot" (
      "entityId",
      kind,
      "expenseTotalCents",
      "expenseCount",
      "primaryGtin",
      "locationName",
      "latestPurchaseDate",
      "quantityVarianceState",
      "componentCount",
      "listFactsComputedAt"
    )
    SELECT
      r."entityId",
      ${entitySchema.enum.product},
      r."expenseTotalCents",
      r."expenseCount",
      r."primaryGtin",
      r."locationName",
      r."latestPurchaseDate",
      r."quantityVarianceState",
      r."componentCount",
      now()
    FROM (${computeProductListFactsRowsSql(sql`SELECT unnest(${uuidArrayParam(uniqueIds)})`)}) r
    ON CONFLICT ("entityId") DO UPDATE SET
      "expenseTotalCents" = EXCLUDED."expenseTotalCents",
      "expenseCount" = EXCLUDED."expenseCount",
      "primaryGtin" = EXCLUDED."primaryGtin",
      "locationName" = EXCLUDED."locationName",
      "latestPurchaseDate" = EXCLUDED."latestPurchaseDate",
      "quantityVarianceState" = EXCLUDED."quantityVarianceState",
      "componentCount" = EXCLUDED."componentCount",
      "listFactsComputedAt" = EXCLUDED."listFactsComputedAt"
  `);
}

export const productListFactsSink = derivedSink({
  preparationBatchSize: 200,
  prepare: async (_db, ids) => ids,
  publish: async (tx, ids) => {
    await refreshProductListFacts(tx, ids);
  },
});

const DIRTY_PRODUCT_LIVE_OVERLAY_LIMIT = 250;
const DIRTY_PRODUCT_LIVE_OVERLAY_LIMIT_SQL = sql.raw(
  String(DIRTY_PRODUCT_LIVE_OVERLAY_LIMIT),
);
const DIRTY_PRODUCT_LIVE_OVERLAY_PROBE_LIMIT_SQL = sql.raw(
  String(DIRTY_PRODUCT_LIVE_OVERLAY_LIMIT + 1),
);
const DERIVED_BROAD_ENTITY_ID_SQL = sql.raw(
  `'${DERIVED_BROAD_ENTITY_ID}'::uuid`,
);
const UUID_TEXT_REGEX_SQL = sql.raw(
  "'^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'",
);

/**
 * Bounded set of Product IDs invalidated by narrow pending child writes in
 * `"DerivedDirtyTarget"`, covering both current foreign keys (including
 * soft-deleted child rows) and pre-write `previous` foreign keys (reassignments
 * and hard deletes). Evaluated once per query as an uncorrelated InitPlan.
 */
// includes-deleted: soft-deleted child rows must still invalidate parent product snapshot
const narrowDirtyChildProductIdsSql = (): SQL => sql`
  WITH child_targets AS MATERIALIZED (
    SELECT c.compute, t."entityId", t.previous
    FROM (VALUES
      ('table:Expense'),
      ('table:Purchase'),
      ('table:EntityExternalId'),
      ('table:InventoryEntry'),
      ('table:Location'),
      ('table:EntityLink')
    ) AS c(compute)
    CROSS JOIN LATERAL (
      SELECT d."entityId", d.previous
      FROM "DerivedDirtyTarget" d
      WHERE d.compute = c.compute
        AND d."entityId" <> ${DERIVED_BROAD_ENTITY_ID_SQL}
      LIMIT ${DIRTY_PRODUCT_LIVE_OVERLAY_PROBE_LIMIT_SQL}
    ) t
  ), narrow_dirty AS MATERIALIZED (
    SELECT ct.compute, ct."entityId", ct.previous
    FROM child_targets ct
    WHERE ct.compute IN (
      SELECT compute
      FROM child_targets
      GROUP BY compute
      HAVING count(*) <= ${DIRTY_PRODUCT_LIVE_OVERLAY_LIMIT_SQL}
    )
  ), resolved_ids AS MATERIALIZED (
    (
      SELECT e."productId" AS id
      FROM narrow_dirty d
      JOIN "Expense" e ON e.id = d."entityId"
      WHERE d.compute = 'table:Expense' AND e."productId" IS NOT NULL
      UNION
      SELECT e."productId" AS id
      FROM narrow_dirty d
      JOIN "Expense" e ON e."purchaseId" = d."entityId"
      WHERE EXISTS (SELECT 1 FROM narrow_dirty WHERE compute = 'table:Purchase')
        AND d.compute = 'table:Purchase'
        AND e."productId" IS NOT NULL
      UNION
      SELECT pei."entityId" AS id
      FROM narrow_dirty d
      JOIN "EntityExternalId" pei ON pei.id = d."entityId"
      WHERE d.compute = 'table:EntityExternalId'
        AND pei."entityKind" = ${sqlEnumConstant(entitySchema, entitySchema.enum.product)}
      UNION
      SELECT ie."productId" AS id
      FROM narrow_dirty d
      JOIN "InventoryEntry" ie ON ie.id = d."entityId"
      WHERE d.compute = 'table:InventoryEntry' AND ie."productId" IS NOT NULL
      UNION
      SELECT l."productId" AS id
      FROM narrow_dirty d
      JOIN "Location" l ON l.id = d."entityId"
      WHERE d.compute = 'table:Location' AND l."productId" IS NOT NULL
      UNION
      SELECT ie."productId" AS id
      FROM narrow_dirty d
      JOIN "InventoryEntry" ie ON ie."locationId" = d."entityId"
      WHERE EXISTS (SELECT 1 FROM narrow_dirty WHERE compute = 'table:Location')
        AND d.compute = 'table:Location'
        AND ie."productId" IS NOT NULL
      UNION
      SELECT el."fromEntityId" AS id
      FROM narrow_dirty d
      JOIN "EntityLink" el ON el.id = d."entityId"
      WHERE d.compute = 'table:EntityLink' AND el.kind = 'productComponent'
      UNION
      SELECT el."toEntityId" AS id
      FROM narrow_dirty d
      JOIN "EntityLink" el ON el.id = d."entityId"
      WHERE d.compute = 'table:EntityLink' AND el.kind = 'productComponent'
      UNION
      SELECT NULLIF(val, '')::uuid AS id
      FROM (
        SELECT DISTINCT d.previous->'productId' AS vals
        FROM narrow_dirty d
        WHERE d.compute IN (
          'table:Expense',
          'table:InventoryEntry',
          'table:Location'
        )
          AND jsonb_typeof(d.previous->'productId') = 'array'
      ) prev
      CROSS JOIN LATERAL jsonb_array_elements_text(prev.vals) AS val
      WHERE val ~* ${UUID_TEXT_REGEX_SQL}
      UNION
      SELECT p.id
      FROM (
        SELECT DISTINCT d.previous->'entityId' AS vals
        FROM narrow_dirty d
        WHERE d.compute = 'table:EntityExternalId'
          AND jsonb_typeof(d.previous->'entityId') = 'array'
      ) prev
      CROSS JOIN LATERAL jsonb_array_elements_text(prev.vals) AS val
      JOIN "Product" p ON p.id = CASE
        WHEN val ~* ${UUID_TEXT_REGEX_SQL}
        THEN val::uuid END
      UNION
      SELECT p.id
      FROM (
        SELECT DISTINCT d.previous->'fromEntityId' AS vals
        FROM narrow_dirty d
        WHERE d.compute = 'table:EntityLink'
          AND jsonb_typeof(d.previous->'fromEntityId') = 'array'
        UNION
        SELECT DISTINCT d.previous->'toEntityId' AS vals
        FROM narrow_dirty d
        WHERE d.compute = 'table:EntityLink'
          AND jsonb_typeof(d.previous->'toEntityId') = 'array'
      ) prev
      CROSS JOIN LATERAL jsonb_array_elements_text(prev.vals) AS val
      JOIN "Product" p ON p.id = CASE
        WHEN val ~* ${UUID_TEXT_REGEX_SQL}
        THEN val::uuid END
    )
    LIMIT ${DIRTY_PRODUCT_LIVE_OVERLAY_PROBE_LIMIT_SQL}
  )
  SELECT id
  FROM resolved_ids
  WHERE (SELECT count(*) <= ${DIRTY_PRODUCT_LIVE_OVERLAY_LIMIT_SQL} FROM resolved_ids)
`;

/**
 * Bounded per-row dirty predicate scoped to `productIdSql`:
 * 1. Direct O(1) PK probe on `"DerivedDirtyTarget"` for `table:Product` /
 *    `product.listFacts` (never suppressed by child queue traffic).
 * 2. Uncorrelated InitPlan `ARRAY(...)` over `narrowDirtyChildProductIdsSql()`,
 *    covering narrow child mutations, reassignments, and hard deletes.
 * Broad/sweep markers (`sweep:product.listFacts`, `DERIVED_BROAD_ENTITY_ID`),
 * bulk child queues above `DIRTY_PRODUCT_LIVE_OVERLAY_LIMIT`, and category-wide
 * changes intentionally serve the last good snapshot while background drain
 * catches up.
 */
const productListFactsDirtySql = (productIdSql: SQL): SQL => sql`(
  EXISTS (
    SELECT 1 FROM "DerivedDirtyTarget" d
    WHERE d.compute IN ('table:Product', 'product.listFacts')
      AND d."entityId" = ${productIdSql}
  )
  OR ${productIdSql} = ANY (ARRAY(${narrowDirtyChildProductIdsSql()}))
)`;

/**
 * Reads a list-fact column from `"ProductReadSnapshot"` when `listFactsComputedAt`
 * is present and no input is dirty, falling back to `liveExpr` otherwise.
 */
export const productListFactsOrLiveSql = (
  productIdSql: SQL,
  snapshotExpr: SQL,
  liveExpr: SQL,
): SQL => sql`CASE
  WHEN EXISTS (
    SELECT 1 FROM "ProductReadSnapshot" prs
    WHERE prs."entityId" = ${productIdSql}
      AND prs."listFactsComputedAt" IS NOT NULL
  ) AND NOT ${productListFactsDirtySql(productIdSql)}
  THEN (
    SELECT ${snapshotExpr} FROM "ProductReadSnapshot" prs
    WHERE prs."entityId" = ${productIdSql}
  )
  ELSE (${liveExpr})
END`;
