import { entitySchema } from "@cubby/schemas/entity";
import { GTIN_KIND, GTIN_SOURCE } from "@cubby/schemas/external-id";
import { parseEntityId } from "@cubby/schemas/identifiers";
import { productQuantityVarianceState } from "@cubby/schemas/product-fields";
import { purchaseLifecycleDisposition } from "@cubby/schemas/purchase-fields";
import { sql, type SQL } from "drizzle-orm";

import { quantityVarianceSql } from "~/domains/product/server/repo/quantity-ledger";
import type { Database, DrizzleTransaction } from "~/server/db";
import { expenseAcquisitionSql } from "~/server/db/computed/expense-aggregate-sql";
import {
  DERIVED_BROAD_ENTITY_ID,
  derivedWriteOpSchema,
} from "~/server/db/derived-write-schema";
import { unwrapDb } from "~/server/db/helpers/core";
import { actualExpenseSql, notDeleted } from "~/server/db/helpers/predicates";
import { uuidArrayParam } from "~/server/db/helpers/query";
import { sqlEnumConstant } from "~/server/db/sql-enum";
import { derivedSink } from "~/server/generic/derived/repo/compute";

const PRODUCT_LIST_FACTS_DIRTY_COMPUTES = sql`
  'sweep:product.listFacts', 'product.listFacts',
  'table:Product', 'table:Expense', 'table:Purchase',
  'table:EntityExternalId', 'table:InventoryEntry',
  'table:Location', 'table:EntityLink', 'table:ProductCategory'
`;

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

const DERIVED_BROAD_ENTITY_ID_SQL = sql.raw(
  `'${DERIVED_BROAD_ENTITY_ID}'::uuid`,
);
const DERIVED_DELETE_OP_SQL = sqlEnumConstant(derivedWriteOpSchema, "delete");

// includes-deleted: newly soft-deleted child rows must still mark parent product list facts dirty
const productListFactsDirtySql = (productIdSql: SQL): SQL => sql`(
  -- includes-deleted: soft-deleted child rows must still invalidate parent product snapshot
  EXISTS (
    SELECT 1 FROM "DerivedDirtyTarget" d
    WHERE d.compute = 'sweep:product.listFacts'
      OR (
        d."entityId" = ${DERIVED_BROAD_ENTITY_ID_SQL}
        AND d.compute IN (${PRODUCT_LIST_FACTS_DIRTY_COMPUTES})
      )
      OR (
        d.compute IN ('table:Product', 'product.listFacts')
        AND (
          d."entityId" = ${productIdSql}
          OR EXISTS (
            SELECT 1 FROM "EntityLink" el
            WHERE el."toEntityId" = ${productIdSql}
              AND el.kind = 'productComponent'
              AND ${notDeleted("el")}
          )
        )
      )
      OR (
        d.compute = 'table:Expense'
        AND (
          -- includes-deleted: soft-deleted expense still dirties its product snapshot
          EXISTS (
            SELECT 1 FROM "Expense" e
            WHERE e.id = d."entityId" AND e."productId" = ${productIdSql}
          )
          OR coalesce(d.previous->'productId', '[]'::jsonb) ? (${productIdSql})::text
          OR EXISTS (
            SELECT 1 FROM "EntityLink" el
            WHERE el."toEntityId" = ${productIdSql}
              AND el.kind = 'productComponent'
              AND ${notDeleted("el")}
          )
          OR d.op = ${DERIVED_DELETE_OP_SQL}
        )
      )
      OR (
        d.compute = 'table:Purchase'
        AND (
          -- includes-deleted: soft-deleted purchase expense still dirties its product snapshot
          EXISTS (
            SELECT 1 FROM "Expense" e
            WHERE e."purchaseId" = d."entityId" AND e."productId" = ${productIdSql}
          )
          OR d.op = ${DERIVED_DELETE_OP_SQL}
        )
      )
      OR (
        d.compute = 'table:EntityExternalId'
        AND (
          -- includes-deleted: soft-deleted external id still dirties its product snapshot
          EXISTS (
            SELECT 1 FROM "EntityExternalId" pei
            WHERE pei.id = d."entityId" AND pei."entityId" = ${productIdSql}
          )
          OR coalesce(d.previous->'entityId', '[]'::jsonb) ? (${productIdSql})::text
          OR d.op = ${DERIVED_DELETE_OP_SQL}
        )
      )
      OR (
        d.compute = 'table:InventoryEntry'
        AND (
          -- includes-deleted: soft-deleted inventory entry still dirties its product snapshot
          EXISTS (
            SELECT 1 FROM "InventoryEntry" ie
            WHERE ie.id = d."entityId" AND ie."productId" = ${productIdSql}
          )
          OR coalesce(d.previous->'productId', '[]'::jsonb) ? (${productIdSql})::text
          OR d.op = ${DERIVED_DELETE_OP_SQL}
        )
      )
      OR (
        d.compute = 'table:Location'
        AND (
          -- includes-deleted: soft-deleted location still dirties its product snapshot
          EXISTS (
            SELECT 1 FROM "Location" l
            WHERE l.id = d."entityId" AND l."productId" = ${productIdSql}
          )
          -- includes-deleted: soft-deleted inventory location still dirties its product snapshot
          OR EXISTS (
            SELECT 1 FROM "InventoryEntry" ie
            WHERE ie."locationId" = d."entityId" AND ie."productId" = ${productIdSql}
          )
          OR coalesce(d.previous->'productId', '[]'::jsonb) ? (${productIdSql})::text
          OR d.op = ${DERIVED_DELETE_OP_SQL}
        )
      )
      OR (
        d.compute = 'table:EntityLink'
        AND (
          -- includes-deleted: soft-deleted component link still dirties its product snapshot
          EXISTS (
            SELECT 1 FROM "EntityLink" el
            WHERE el.id = d."entityId"
              AND (el."fromEntityId" = ${productIdSql} OR el."toEntityId" = ${productIdSql})
          )
          OR coalesce(d.previous->'fromEntityId', '[]'::jsonb) ? (${productIdSql})::text
          OR coalesce(d.previous->'toEntityId', '[]'::jsonb) ? (${productIdSql})::text
          OR d.op = ${DERIVED_DELETE_OP_SQL}
        )
      )
      OR d.compute = 'table:ProductCategory'
  )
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
