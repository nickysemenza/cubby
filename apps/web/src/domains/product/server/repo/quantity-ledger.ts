import {
  type ProductId,
  productId,
  locationId,
} from "@cubby/schemas/identifiers";
import type {
  ProductQuantityLedgerOut,
  ProductQuantitySummaryOut,
} from "@cubby/schemas/product";
import { productPrimaryPlacement } from "@cubby/schemas/product";
import {
  and,
  eq,
  inArray,
  isNotNull,
  isNull,
  ne,
  or,
  type SQL,
  sql,
} from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { z } from "zod";

import { inventoryAmountSql } from "~/domains/inventory/server/repo/helpers";
import { loadLocationAncestors } from "~/domains/location/server/repo/tree";
import {
  kitAncestorCteSql,
  kitAncestorCteText,
  kitProjectionFrom,
  kitSeedForProductAlias,
  kitSeedForProductIds,
  MAX_KIT_PROJECTION_DEPTH,
  ownOnly,
  projectionRows,
  unitWeighted,
} from "~/domains/product/server/repo/kit-projection";
import {
  onHandLabel,
  packSizesFromLines,
  quantityLabel,
} from "~/domains/product/server/repo/quantity-label";
import { deriveProductQuantitySummary } from "~/domains/product/server/repo/quantity-summary";
import {
  serviceProductIdSql,
  serviceProductSqlText,
} from "~/domains/product/server/repo/service-category";
import type { Database, DrizzleClient, DrizzleTransaction } from "~/server/db";
import {
  actualExpense,
  expenseAcquisitionSql,
  expenseCostDollarsSql,
  expensePackCount,
  expensePackCountSql,
  expenseSignedPackCountSql,
  expenseSignedQuantitySql,
} from "~/server/db/computed/expense-aggregate-sql";
import { unwrapDb } from "~/server/db/helpers/core";
import { notDeleted, actualExpenseSql } from "~/server/db/helpers/predicates";
import { uuidArrayParam } from "~/server/db/helpers/query";
/** Canonical read-time quantity ledger: known balance is acquired minus exited; unknown quantities stay explicit. */
import {
  expense,
  inventoryEntry,
  location,
  product,
  project,
  purchase,
  vendor,
} from "~/server/db/schema";
import { liveAliasSqlText } from "~/server/lib/live-row";

export type QuantityLedger = ProductQuantityLedgerOut;

export const EMPTY_QUANTITY_LEDGER: QuantityLedger = {
  acquiredUnits: 0,
  exitedUnits: 0,
  expectedQuantity: 0,
  unknownAcquisitionLines: 0,
  unknownExitLines: 0,
  measuredAcquisitionLines: 0,
  measuredExitLines: 0,
  label: "0",
  locationCount: 0,
};

const projectedQuantityRowSchema = z.object({
  productId,
  acquiredUnits: z.number(),
  exitedUnits: z.number(),
  unknownAcquisitionLines: z.number().int(),
  unknownExitLines: z.number().int(),
  measuredAcquisitionLines: z.number().int(),
  measuredExitLines: z.number().int(),
  lines: z
    .array(
      z.object({
        name: z.string().nullable(),
        quantity: z.number().nullable(),
        unit: z.string().nullable(),
      }),
    )
    .nullable(),
  ledgerLines: z.number().int(),
  ownExpectedQuantity: z.number(),
  hasKitContributions: z.boolean(),
});

const QUANTITY_PACK_COUNT = expensePackCountSql("kqe");
const QUANTITY_ACQUISITION = expenseAcquisitionSql("kqe");

/**
 * Own ledger contributions use signed known quantities only; kit projection is intentionally excluded.
 * `uncounted` lines have no pack count, so no balance over them is complete. `measured` are the weighed ones among them.
 */
const QUANTITY_OWN_MEASURES = `COALESCE(sum(GREATEST(${expenseSignedPackCountSql("kqe")}, 0)), 0) AS "acquiredUnits",
         COALESCE(sum(-LEAST(${expenseSignedPackCountSql("kqe")}, 0)), 0) AS "exitedUnits",
         count(*) FILTER (WHERE ${QUANTITY_PACK_COUNT} IS NULL AND ${QUANTITY_ACQUISITION} IS TRUE) AS "uncountedAcquisitionLines",
         count(*) FILTER (WHERE ${QUANTITY_PACK_COUNT} IS NULL AND ${QUANTITY_ACQUISITION} IS NOT TRUE) AS "uncountedExitLines",
         count(*) FILTER (WHERE kqe."productQuantityUnit" IS NOT NULL AND ${QUANTITY_ACQUISITION} IS TRUE) AS "measuredAcquisitionLines",
         count(*) FILTER (WHERE kqe."productQuantityUnit" IS NOT NULL AND ${QUANTITY_ACQUISITION} IS NOT TRUE) AS "measuredExitLines",
         count(*) AS "ledgerLines"`;
const QUANTITY_OWN_PREDICATES = `NOT ${serviceProductSqlText('kqe."productId"')} AND ${liveAliasSqlText("kqe")} AND ${actualExpenseSql("kqe")} AND NOT EXISTS (SELECT 1 FROM "Purchase" kqp WHERE kqp.id = kqe."purchaseId" AND ${liveAliasSqlText("kqp")} AND kqp."lifecycleDisposition" = 'cancelled')`;
const QUANTITY_OWN_AGGREGATE = `SELECT ${QUANTITY_OWN_MEASURES}
    FROM "Expense" kqe
   WHERE kqe."productId" = ka."productId" AND ${QUANTITY_OWN_PREDICATES}`;

/** The target's own lines, oldest first, for the quantity label. */
const QUANTITY_OWN_LINES = `(SELECT jsonb_agg(jsonb_build_object(
             'name', kqe.name,
             'quantity', ${expenseSignedQuantitySql("kqe")},
             'unit', kqe."productQuantityUnit"
           ) ORDER BY kqe.date NULLS LAST, kqe.id)
      FROM "Expense" kqe
     WHERE kqe."productId" = ka.target AND ${QUANTITY_OWN_PREDICATES})`;

const QUANTITY_PROJECTION_FROM = kitProjectionFrom(QUANTITY_OWN_AGGREGATE);

const PROJECTED_ACQUIRED = `CASE WHEN bool_or(${serviceProductSqlText("ka.target")}) THEN 0 ELSE ${unitWeighted('"acquiredUnits"')} END`;
const PROJECTED_EXITED = `CASE WHEN bool_or(${serviceProductSqlText("ka.target")}) THEN 0 ELSE ${unitWeighted('"exitedUnits"')} END`;
const PROJECTED_EXPECTED = `COALESCE(${PROJECTED_ACQUIRED} - ${PROJECTED_EXITED}, 0)::double precision`;
const PROJECTED_COMPARABLE_HISTORY = `COALESCE(sum(ko."uncountedAcquisitionLines") + sum(ko."uncountedExitLines"), 0) = 0 AND COALESCE(${PROJECTED_ACQUIRED} + ${PROJECTED_EXITED}, 0) > 0`;
/** A kit's own weight says nothing about one part, so only the Product's weighed lines are known. */
const PROJECTED_UNKNOWN_ACQUISITIONS = `(COALESCE(sum(ko."uncountedAcquisitionLines"), 0) - COALESCE(${ownOnly('"measuredAcquisitionLines"')}, 0))::int`;
const PROJECTED_UNKNOWN_EXITS = `(COALESCE(sum(ko."uncountedExitLines"), 0) - COALESCE(${ownOnly('"measuredExitLines"')}, 0))::int`;

/**
 * Correlated scalar for Product root-list sorting and filtering.
 * `productAlias` must be the enclosing query's alias — the relational query
 * builder uses the lowercase `"product"`, plain selects use `"Product"`.
 *
 * Hand-qualified raw SQL on purpose: an interpolated Drizzle column in a
 * cross-table correlated reference gets prefix-stripped by `buildSelection`
 * and silently self-joins (see the warning block in repo/purchase.ts).
 */
export const expectedQuantitySql = (productAlias = '"product"') =>
  `(${kitAncestorCteText(kitSeedForProductAlias(productAlias))}
    SELECT ${PROJECTED_EXPECTED}
    ${QUANTITY_PROJECTION_FROM})`;

/** A negative balance needs a known exit on the Product or a kit ancestor. */
export const productsWithKnownExits = sql`
  WITH RECURSIVE exits(id, depth) AS (
    SELECT DISTINCT e."productId", 0 FROM "Expense" e
    WHERE ${notDeleted("e")} AND ${sql.raw(actualExpenseSql("e"))}
      AND e."productId" IS NOT NULL AND ${sql.raw(expenseSignedPackCountSql("e"))} < 0
    UNION
    SELECT link."toEntityId", exits.depth + 1
    FROM exits
    JOIN "Product" parent ON parent.id = exits.id AND ${notDeleted("parent")}
    JOIN "EntityLink" link ON link."fromEntityId" = exits.id
      AND link."kind" = 'productComponent' AND ${notDeleted("link")}
    WHERE exits.depth < ${MAX_KIT_PROJECTION_DEPTH}
  )
  SELECT DISTINCT id FROM exits`;

/** Nonpositive projected balance with no uncounted acquisitions. */
export const knownNonpositiveQuantitySql = (productAlias = '"product"') =>
  `(${kitAncestorCteText(kitSeedForProductAlias(productAlias))}
    SELECT ${PROJECTED_EXPECTED} <= 0
      AND COALESCE(sum(ko."uncountedAcquisitionLines"), 0)::int = 0
    ${QUANTITY_PROJECTION_FROM})`;

/** A complete quantity history whose recorded exits account for every acquisition. */
export const fullyExitedQuantitySql = (productAlias: string) =>
  `(${kitAncestorCteText(kitSeedForProductAlias(productAlias))}
    SELECT ${PROJECTED_COMPARABLE_HISTORY} AND ${PROJECTED_EXPECTED} = 0
    ${QUANTITY_PROJECTION_FROM})`;

/** Projected unquantified acquisition and exit lines together. */
export const unknownQuantityLinesSql = (productAlias = '"product"') =>
  `(${kitAncestorCteText(kitSeedForProductAlias(productAlias))}
    SELECT ${PROJECTED_UNKNOWN_ACQUISITIONS} + ${PROJECTED_UNKNOWN_EXITS}
    ${QUANTITY_PROJECTION_FROM})`;

const onHandUnitsProjection = (
  inventoryCount = "ohu_inv.n",
  locationCount = "ohu_loc.n",
) => `CASE
             WHEN ${inventoryCount} = 0 AND ${locationCount} = 0 THEN NULL
             WHEN ohu_inv.noncount THEN NULL
             ELSE COALESCE(ohu_inv.qty, 0) + ${locationCount}
           END::double precision`;

/** Stock evidence shared by correlated and grouped reads; each adds its product condition. */
const ON_HAND_INVENTORY = `count(*) AS n,
                   bool_or(ohu_i."amountUnit" <> 'each') AS noncount,
                   sum(ohu_i."amountValue"::numeric) AS qty
              FROM "InventoryEntry" ohu_i
              JOIN "Location" ohu_l
                ON ohu_l."id" = ohu_i."locationId" AND ${liveAliasSqlText("ohu_l")}
             WHERE ${liveAliasSqlText("ohu_i")}`;
const ON_HAND_LOCATIONS = `count(*) AS n
              FROM "Location" ohu_ol
             WHERE ${liveAliasSqlText("ohu_ol")}`;

/** On-hand filters are null wherever the UI shows an unavailable value; include shelf and installed placements consistently. */
export const onHandUnitsSql = (productAlias = '"product"') =>
  `(SELECT CASE WHEN ${serviceProductSqlText(`${productAlias}."id"`)} THEN NULL ELSE ${onHandUnitsProjection()} END
      FROM (SELECT ${ON_HAND_INVENTORY}
               AND ohu_i."productId" = ${productAlias}."id") ohu_inv,
           (SELECT ${ON_HAND_LOCATIONS}
               AND ohu_ol."productId" = ${productAlias}."id") ohu_loc)`;

/**
 * Shelf minus ledger where known unit history is comparable. Missing or
 * unquantified ledger history leaves variance unknown; filters also require
 * stock rather than treating untouched Products as reconciled.
 *
 * includes-installed: inherited from `onHandUnitsSql` — see that doc.
 * Comparability and expected balance share one kit-ledger projection.
 */
export const quantityVarianceSql = (productAlias = '"product"') =>
  `(${kitAncestorCteText(kitSeedForProductAlias(productAlias))}
    SELECT CASE WHEN ${PROJECTED_COMPARABLE_HISTORY}
      THEN ${onHandUnitsSql(productAlias)} - ${PROJECTED_EXPECTED} END
    ${QUANTITY_PROJECTION_FROM})`;

export interface ProductQuantityProjection {
  quantityLedger: QuantityLedger;
  hasLedgerOrLocations: boolean;
  ownExpectedQuantity: number;
  hasKitContributions: boolean;
}

/**
 * Single kit-projected ledger and direct-ownership quantity read for a batch of
 * products, plus their identity-location counts. Both `loadProductQuantityLedgers`
 * and `loadProductStockFacts` read through this one CTE rather than walking the
 * kit graph twice.
 */
export const loadProductQuantityProjections = async (
  db: Database | DrizzleTransaction,
  ids: readonly ProductId[],
): Promise<Map<ProductId, ProductQuantityProjection>> => {
  if (ids.length === 0) return new Map();

  const query = sql`${kitAncestorCteSql(kitSeedForProductIds(ids))}
    SELECT ka.target AS "productId",
           COALESCE(${sql.raw(PROJECTED_ACQUIRED)}, 0)::double precision AS "acquiredUnits",
           COALESCE(${sql.raw(PROJECTED_EXITED)}, 0)::double precision AS "exitedUnits",
           ${sql.raw(PROJECTED_UNKNOWN_ACQUISITIONS)} AS "unknownAcquisitionLines",
           ${sql.raw(PROJECTED_UNKNOWN_EXITS)} AS "unknownExitLines",
           COALESCE(${sql.raw(ownOnly('"measuredAcquisitionLines"'))}, 0)::int AS "measuredAcquisitionLines",
           COALESCE(${sql.raw(ownOnly('"measuredExitLines"'))}, 0)::int AS "measuredExitLines",
           ${sql.raw(QUANTITY_OWN_LINES)} AS "lines",
           COALESCE(sum(ko."ledgerLines"), 0)::int AS "ledgerLines",
           COALESCE(${sql.raw(ownOnly(`"acquiredUnits"`))} - ${sql.raw(ownOnly(`"exitedUnits"`))}, 0)::double precision AS "ownExpectedQuantity",
           COALESCE(bool_or(ka.depth > 0 AND ko."ledgerLines" > 0), false) AS "hasKitContributions"
      ${sql.raw(QUANTITY_PROJECTION_FROM)}
     GROUP BY ka.target`;

  const rows = projectionRows(
    await unwrapDb(db).execute(query),
    projectedQuantityRowSchema,
  );

  const locationRows = await unwrapDb(db)
    .select({
      productId: location.productId,
      locationCount: sql<number>`count(*)::int`,
    })
    .from(location)
    .where(
      and(
        notDeleted(location),
        isNotNull(location.productId),
        inArray(location.productId, [...ids]),
      ),
    )
    .groupBy(location.productId);
  const locationCounts = new Map<ProductId, number>();
  for (const row of locationRows) {
    if (row.productId === null) continue;
    locationCounts.set(row.productId, Number(row.locationCount));
  }

  const sizes = packSizesFromLines(rows.flatMap((row) => row.lines ?? []));
  const byProduct = new Map<ProductId, ProductQuantityProjection>();
  for (const row of rows) {
    const ledgerLines = Number(row.ledgerLines);
    const locationCount = locationCounts.get(row.productId) ?? 0;
    const acquiredUnits = ledgerLines === 0 ? 0 : Number(row.acquiredUnits);
    const exitedUnits = ledgerLines === 0 ? 0 : Number(row.exitedUnits);
    byProduct.set(row.productId, {
      quantityLedger: {
        acquiredUnits,
        exitedUnits,
        expectedQuantity: acquiredUnits - exitedUnits,
        unknownAcquisitionLines:
          ledgerLines === 0 ? 0 : Number(row.unknownAcquisitionLines),
        unknownExitLines: ledgerLines === 0 ? 0 : Number(row.unknownExitLines),
        measuredAcquisitionLines: row.measuredAcquisitionLines,
        measuredExitLines: row.measuredExitLines,
        label: quantityLabel({
          units: acquiredUnits - exitedUnits,
          lines: row.lines ?? [],
          sizes,
          complete: !row.hasKitContributions,
        }),
        locationCount,
      },
      hasLedgerOrLocations: ledgerLines > 0 || locationCount > 0,
      ownExpectedQuantity: Number(row.ownExpectedQuantity),
      hasKitContributions: row.hasKitContributions,
    });
  }
  return byProduct;
};

/**
 * Batch-load the quantity ledger for a page of products.
 * Absence still means "no ledger lines and no identity locations".
 */
export const loadProductQuantityLedgers = async (
  db: Database | DrizzleTransaction,
  ids: readonly ProductId[],
): Promise<Map<ProductId, QuantityLedger>> => {
  const projections = await loadProductQuantityProjections(db, ids);
  const byProduct = new Map<ProductId, QuantityLedger>();
  for (const [id, projection] of projections) {
    if (projection.hasLedgerOrLocations) {
      byProduct.set(id, projection.quantityLedger);
    }
  }
  return byProduct;
};

/**
 * Live inventory amounts in live locations, grouped by product. Shared by
 * stock facts and compact quantity summaries so both enforce live locations.
 */
export const loadLiveProductInventoryAmounts = async (
  db: Database | DrizzleTransaction,
  ids: readonly ProductId[],
): Promise<
  Map<ProductId, Array<{ amount: { value: number; unit: string } }>>
> => {
  if (ids.length === 0) return new Map();
  const rows = await unwrapDb(db)
    .select({
      productId: inventoryEntry.productId,
      amount: inventoryAmountSql,
    })
    .from(inventoryEntry)
    .innerJoin(
      location,
      and(eq(location.id, inventoryEntry.locationId), notDeleted(location)),
    )
    .where(
      and(
        notDeleted(inventoryEntry),
        inArray(inventoryEntry.productId, [...ids]),
      ),
    );
  const byProduct = new Map<
    ProductId,
    Array<{ amount: { value: number; unit: string } }>
  >();
  for (const row of rows) {
    const bucket = byProduct.get(row.productId) ?? [];
    bucket.push({ amount: row.amount });
    byProduct.set(row.productId, bucket);
  }
  return byProduct;
};

const productMovementExpenseWhere = (
  productIds: readonly ProductId[],
  options: { includePlanned?: boolean; excludeServices?: boolean } = {},
) =>
  and(
    inArray(expense.productId, [...productIds]),
    notDeleted(expense),
    options.includePlanned ? undefined : actualExpense(),
    options.excludeServices
      ? sql`NOT ${serviceProductIdSql(sql`${expense.productId}`)}`
      : undefined,
  );

/**
 * Shared lean product-linked Expense + Purchase movement reader for ownership
 * timelines (no vendor/project joins).
 */
export const loadProductMovementExpenses = async (
  client: DrizzleClient | DrizzleTransaction,
  productIds: readonly ProductId[],
  options: { includePlanned?: boolean; excludeServices?: boolean } = {},
) => {
  if (productIds.length === 0) return [];
  return client
    .select({
      productId: expense.productId,
      expenseDate: expense.date,
      purchaseDate: purchase.date,
      cost: expenseCostDollarsSql(),
      quantity: expensePackCount(),
      lineKind: expense.lineKind,
    })
    .from(expense)
    .leftJoin(
      purchase,
      and(eq(purchase.id, expense.purchaseId), notDeleted(purchase)),
    )
    .where(
      and(
        productMovementExpenseWhere(productIds, options),
        or(isNull(purchase.id), ne(purchase.lifecycleDisposition, "cancelled")),
      ),
    );
};

/**
 * Detailed product-linked Expense + Purchase + Vendor + effective Project
 * movement reader for the product movement timeline.
 */
export const loadProductMovementExpenseDetails = async (
  client: DrizzleClient | DrizzleTransaction,
  productIds: readonly ProductId[],
  projectIdSql: SQL,
  options: { includePlanned?: boolean; excludeServices?: boolean } = {},
) => {
  if (productIds.length === 0) return [];
  return client
    .select({
      expenseCode: expense.shortcode,
      expenseName: expense.name,
      expenseDate: expense.date,
      cost: expenseCostDollarsSql(),
      quantity: expensePackCount(),
      weight: sql<number | null>`abs(${expense.productQuantity})`,
      weightUnit: expense.productQuantityUnit,
      quantityDirection: sql<number | null>`sign(${expense.productQuantity})`,
      future: expense.future,
      lineKind: expense.lineKind,
      productId: expense.productId,
      purchaseId: purchase.id,
      purchaseCode: purchase.shortcode,
      purchaseDate: purchase.date,
      purchaseDisplayLabel: purchase.displayLabel,
      orderId: purchase.orderId,
      vendorCode: vendor.shortcode,
      vendorName: vendor.name,
      projectCode: project.shortcode,
      projectName: project.name,
    })
    .from(expense)
    .leftJoin(
      purchase,
      and(eq(purchase.id, expense.purchaseId), notDeleted(purchase)),
    )
    .leftJoin(vendor, and(eq(vendor.id, purchase.vendorId), notDeleted(vendor)))
    .leftJoin(project, and(eq(project.id, projectIdSql), notDeleted(project)))
    .where(
      and(
        productMovementExpenseWhere(productIds, options),
        or(isNull(purchase.id), ne(purchase.lifecycleDisposition, "cancelled")),
      ),
    );
};

const placementRowSchema = z.object({
  productId,
  locationId,
  shortcode: z.string(),
  name: z.string(),
  onHand: z.number(),
  onHandUnits: z.number().nullable(),
  amounts: z.array(z.object({ value: z.number(), unit: z.string() })),
});

/** One bounded stock aggregate and one ancestor batch for the whole page.
 * Identity Locations count as one owned unit, as in onHandUnitsSql.
 * Activity breaks quantity ties; the public code makes exact ties stable. */
export const loadProductPlacementFacts = async (
  db: Database,
  ids: readonly ProductId[],
): Promise<
  Map<
    ProductId,
    {
      primaryPlacement: z.infer<typeof productPrimaryPlacement>;
      onHandUnits: number | null;
      onHandUnitsLabel: string | null;
    }
  >
> => {
  if (ids.length === 0) return new Map();
  const stockInventory = alias(inventoryEntry, "i");
  const stockLocation = alias(location, "l");
  const stockProduct = alias(product, "p");
  const rows = projectionRows(
    await unwrapDb(db).execute(sql`
    WITH stock AS (
      SELECT i."productId", i."locationId", i."amountValue"::double precision AS quantity,
        i."amountUnit" AS unit, i."amountUnit" <> 'each' AS noncount, i."updatedAt" AS activity
      FROM "InventoryEntry" i
      JOIN "Location" l ON l.id = i."locationId" AND ${notDeleted(stockLocation)}
      WHERE ${notDeleted(stockInventory)} AND i."productId" = ANY(${uuidArrayParam(ids)})
      UNION ALL
      SELECT l."productId", l.id, 1::double precision, 'each', false, l."updatedAt"
      FROM "Location" l
      WHERE ${notDeleted(stockLocation)} AND l."productId" = ANY(${uuidArrayParam(ids)})
    ), places AS (
      SELECT "productId", "locationId", sum(quantity) AS "onHand",
        bool_or(noncount) AS noncount, max(activity) AS activity
      FROM stock GROUP BY "productId", "locationId"
    ), ranked AS (
      SELECT places.*, l.shortcode, l.name,
        CASE WHEN bool_or(noncount) OVER (PARTITION BY places."productId") THEN NULL
          ELSE sum("onHand") OVER (PARTITION BY places."productId") END AS "onHandUnits",
        row_number() OVER (PARTITION BY places."productId"
          ORDER BY "onHand" DESC, activity DESC, l.shortcode) AS rank
      FROM places JOIN "Location" l ON l.id = places."locationId"
      JOIN "Product" p ON p.id = places."productId" AND ${notDeleted(stockProduct)}
      WHERE NOT ${serviceProductIdSql(sql`p.id`)}
    )
    SELECT "productId", "locationId", shortcode, name, "onHand", "onHandUnits",
      (SELECT jsonb_agg(jsonb_build_object('value', a.value, 'unit', a.unit) ORDER BY a.unit)
         FROM (SELECT sum(stock.quantity) AS value, stock.unit FROM stock
                WHERE stock."productId" = ranked."productId" GROUP BY stock.unit) a) AS amounts
    FROM ranked WHERE rank = 1
  `),
    placementRowSchema,
  );
  const ancestors = await loadLocationAncestors(
    db,
    rows.map((row) => row.locationId),
  );
  return new Map(
    rows.map((row) => [
      row.productId,
      {
        primaryPlacement: {
          locationId: row.shortcode,
          path: [
            ...(ancestors.get(row.locationId) ?? []).map((rung) => rung.name),
            row.name,
          ].join(" › "),
          onHand: row.onHand,
        },
        onHandUnits: row.onHandUnits,
        onHandUnitsLabel: onHandLabel(
          row.amounts.map((amount) => ({ amount })),
          0,
        ),
      },
    ]),
  );
};

/**
 * Bounded batch of the same three quantity values the product list renders.
 * Shares live-location, identity-location, and mixed-unit rules with stock facts.
 */
export const loadProductQuantitySummaries = async (
  db: Database | DrizzleTransaction,
  ids: readonly ProductId[],
): Promise<Map<ProductId, ProductQuantitySummaryOut>> => {
  if (ids.length === 0) return new Map();

  // Keep these sequential: callers may pass a transaction-bound pg client.
  const ledgers = await loadProductQuantityLedgers(db, ids);
  const services = new Set(
    (
      await unwrapDb(db)
        .select({ id: product.id })
        .from(product)
        .where(
          and(
            inArray(product.id, [...ids]),
            notDeleted(product),
            serviceProductIdSql(sql`${product.id}`),
          ),
        )
    ).map((row) => row.id),
  );
  const inventories = await loadLiveProductInventoryAmounts(db, ids);

  const summaries = new Map<ProductId, ProductQuantitySummaryOut>();
  for (const id of ids) {
    summaries.set(
      id,
      deriveProductQuantitySummary(
        inventories.get(id) ?? [],
        ledgers.get(id) ?? EMPTY_QUANTITY_LEDGER,
        services.has(id),
      ),
    );
  }
  return summaries;
};
