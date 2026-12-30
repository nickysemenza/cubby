import type { FieldResolution } from "@cubby/schemas/field-resolution";
import {
  type IngredientId,
  expenseId,
  expenseShortcode,
  priceShortcode,
  purchaseId,
  type ProductId,
  productId,
} from "@cubby/schemas/identifiers";
import { productPaidPrice } from "@cubby/schemas/product";
import { isServiceProductCategory } from "@cubby/schemas/product-category-fields";
import {
  productMeasuredPrice,
  type ProductMeasuredPrice,
  productPriceFacts,
  productRecordedPrice,
} from "@cubby/schemas/product-fields";
import type { RawProductOutput } from "@cubby/schemas/product-raw-read";
import { round2 } from "@cubby/schemas/values/money";
import {
  and,
  getTableName,
  inArray,
  isNotNull,
  sql,
  type SQL,
} from "drizzle-orm";
import { z } from "zod";

import {
  ACTUAL_PRINCIPAL_PRODUCT_LINES,
  PRICING_MEASURED_PREDICATES,
  PRICING_OWN_PREDICATES,
  PRICING_PACK_COUNT,
  PRINCIPAL_PRODUCT_FACTS,
} from "~/domains/product/server/repo/acquisition-lines";
import {
  costWeighted,
  kitAncestorCteSql,
  kitProjectionFrom,
  kitSeedForProductIds,
  ownOnly,
  projectionRows,
  unitWeighted,
} from "~/domains/product/server/repo/kit-projection";
import {
  serviceCategorySql,
  serviceProductSqlText,
} from "~/domains/product/server/repo/service-category";
import { formatCurrency } from "~/lib/number-format";
import {
  formatMeasuredPriceExplanation,
  formatMeasuredPriceLabel,
} from "~/lib/unit-price-format";
import type { Database, DrizzleTransaction } from "~/server/db";
import { unwrapDb } from "~/server/db/helpers/core";
import { notDeleted, actualExpenseSql } from "~/server/db/helpers/predicates";
import { uuidArrayParam } from "~/server/db/helpers/query";
import { product } from "~/server/db/schema";
import {
  storedDerivedSql,
  type StoredDerivedRead,
} from "~/server/generic/derived/repo/read";
import { liveAliasSqlText } from "~/server/lib/live-row";
import { wasm } from "~/server/wasm";

export type ProductPricing = RawProductOutput["pricing"];

export type PricingAggregate = Omit<
  z.infer<typeof pricingAggregateRowSchema>,
  "productId"
>;

export type RecordedPrice = z.infer<typeof productRecordedPrice>;
export type SavedPrice = RecordedPrice & {
  seenOn: string;
  /** Before rounding to cents, for multiplying by a quantity. */
  exactPrice: number;
};

const EMPTY_AGGREGATE: PricingAggregate = {
  service: false,
  knownCost: 0,
  knownExpenseCount: 0,
  unknownExpenseCount: 0,
  knownUnitCount: 0,
};

const pricingAggregateRowSchema = z.object({
  productId,
  service: z.boolean().optional(),
  knownCost: z.number(),
  knownUnitCount: z.number(),
  knownExpenseCount: z.number().int(),
  unknownExpenseCount: z.number().int(),
});

/**
 * The weighted all-history unit cost, unrounded.
 *
 * `resolveProductPricing` rounds this to cents because `derivedPrice` is shown
 * as a price. Valuation must not: rounding the quotient before quantity
 * multiplies it introduces rounding error — a kit split into 2 units at a
 * $37.97 ledger cost derives $18.985/unit, which rounds to $18.99 and
 * re-multiplies to $37.98 (one cent the ledger never spent).
 *
 * Feeding the exact value to the valuation money edge fixes the case where one
 * entry holds all N units; when units span several entries, each entry's
 * `valuation` still rounds independently into a `real` column, so the sum can
 * still differ by cents.
 */
const derivedPriceExact = (aggregate: PricingAggregate): number | null =>
  aggregate.knownUnitCount > 0
    ? aggregate.knownCost / aggregate.knownUnitCount
    : null;

const roundOrNull = (value: number | null): number | null =>
  value === null ? null : round2(value);

/**
 * Resolve the public pricing contract from the live Expense aggregate, then
 * the best saved Price. Historical money never lands on Product: the aggregate
 * is rebuilt from Expense whenever a caller needs it.
 */
export const resolveProductPricing = (
  aggregate: PricingAggregate & {
    derivedPrice?: number | null;
  } = EMPTY_AGGREGATE,
  recorded: RecordedPrice | null = null,
  measured: readonly ProductMeasuredPrice[] = [],
): ProductPricing => {
  const derivedPrice = aggregate.service
    ? null
    : aggregate.derivedPrice === undefined
      ? roundOrNull(derivedPriceExact(aggregate))
      : aggregate.derivedPrice;
  const recordedPrice =
    aggregate.service || !recorded
      ? null
      : productRecordedPrice.parse(recorded);
  const measuredPrices = aggregate.service
    ? []
    : z.array(productMeasuredPrice).parse(measured);
  const effectivePrice = aggregate.service
    ? null
    : (derivedPrice ?? recordedPrice?.price ?? null);
  const firstMeasured =
    aggregate.service || effectivePrice !== null
      ? null
      : (measuredPrices[0] ?? null);
  return {
    cost: {
      amount: effectivePrice,
      label:
        effectivePrice !== null
          ? formatCurrency(effectivePrice)
          : firstMeasured
            ? formatMeasuredPriceLabel(firstMeasured)
            : null,
      explanation: firstMeasured
        ? formatMeasuredPriceExplanation(firstMeasured)
        : "Item cost uses the Expense-derived unit price (including kit shares), then the best saved Price.",
      chargeCount: 0,
      latestCharge: null,
    },
    derivedPrice,
    recordedPrice,
    effectivePrice,
    source: effectivePrice !== null ? "derived" : "none",
    knownExpenseCount: aggregate.knownExpenseCount,
    unknownExpenseCount: aggregate.unknownExpenseCount,
    knownUnitCount: aggregate.knownUnitCount,
    partial:
      aggregate.knownExpenseCount > 0 && aggregate.unknownExpenseCount > 0,
    measuredPrices,
  };
};

/** Resolve the read-only valuation price field metadata from canonical pricing. */
export const resolveProductPriceField = (
  pricing: ProductPricing,
  service = false,
): FieldResolution => {
  const recorded = pricing.derivedPrice === null ? pricing.recordedPrice : null;
  const fallbackValue = pricing.derivedPrice ?? recorded?.price ?? null;
  // Purchase history aggregates many Expenses and kit shares, so it cannot
  // honestly point at one record. A saved Price is one record.
  const fallbackSource = recorded
    ? {
        entityKind: "price" as const,
        entityId: recorded.id,
        name: recorded.seller,
      }
    : null;
  return {
    mode: "inherit",
    storedValue: null,
    value: pricing.effectivePrice,
    assignmentAllowed: !service,
    ...(service ? { emptyReason: "not_applicable" as const } : {}),
    fallbackValue,
    source: service
      ? "not applicable to services"
      : pricing.derivedPrice !== null
        ? "expense-derived unit price"
        : recorded
          ? recorded.estimated
            ? "saved price estimate"
            : "saved price"
          : "no valuation price",
    sourceEntity: fallbackSource,
    fallbackSource,
    matchesFallback: false,
    canReset: false,
  };
};

/** The measures of one product's {@link PRICING_OWN_PREDICATES} rows, for {@link kitProjectionFrom}. */
const PRICING_OWN_MEASURES = `(sum(kpe."costMinor") FILTER (WHERE ${PRICING_PACK_COUNT} IS NOT NULL) / 100.0)::double precision AS "knownCost",
         sum(abs(${PRICING_PACK_COUNT})) AS "knownUnitCount",
         count(*) FILTER (WHERE ${PRICING_PACK_COUNT} IS NOT NULL) AS "knownExpenseCount",
         count(*) FILTER (WHERE ${PRICING_PACK_COUNT} IS NULL) AS "unknownExpenseCount"`;

/** Bound receipt history per product, not across the entire list. Preserve
 * each line so repeated purchases on one date remain inspectable. */
export async function loadProductPaidPrices(
  db: Database | DrizzleTransaction,
  ids: readonly ProductId[],
) {
  if (!ids.length) return [];
  return projectionRows(
    await unwrapDb(db).execute(sql`
      SELECT p.shortcode AS "productId", paid.*
      FROM "Product" p
      CROSS JOIN LATERAL (
        SELECT kpe.shortcode AS "expenseId", kpe.name AS "expenseName", coalesce(po.date, kpe.date)::text AS date,
               kpe."costMinor"::float8 AS "costMinor", ${sql.raw(PRICING_PACK_COUNT)} AS quantity
        FROM "Expense" kpe
        LEFT JOIN "Purchase" po ON po.id = kpe."purchaseId" AND ${sql.raw(liveAliasSqlText("po"))}
        WHERE kpe."productId" = p.id AND ${sql.raw(ACTUAL_PRINCIPAL_PRODUCT_LINES)}
          AND coalesce(po.date, kpe.date) IS NOT NULL AND kpe."costMinor" >= 0 AND ${sql.raw(PRICING_PACK_COUNT)} > 0
        ORDER BY coalesce(po.date, kpe.date) DESC, kpe.id DESC
        LIMIT 24
      ) paid
      WHERE p.id = ANY(${uuidArrayParam(ids)}) AND ${sql.raw(liveAliasSqlText("p"))}
    `),
    productPaidPrice,
  );
}

const latestPaidPriceRow = z.object({
  productId: z.string(),
  date: z.iso.date(),
  costMinor: z.number(),
  quantity: z.number(),
});

/** Latest positive-cost acquisition per Product, filtered before LIMIT 1. */
export async function loadLatestProductPaidPrices(
  db: Database | DrizzleTransaction,
  ids: readonly ProductId[],
): Promise<Map<string, { date: string; price: number; quantity: number }>> {
  if (!ids.length) return new Map();
  const rows = projectionRows(
    await unwrapDb(db).execute(sql`
      SELECT p.shortcode AS "productId", paid.*
      FROM "Product" p
      CROSS JOIN LATERAL (
        SELECT coalesce(po.date, kpe.date)::text AS date,
               kpe."costMinor"::float8 AS "costMinor", ${sql.raw(PRICING_PACK_COUNT)} AS quantity
        FROM "Expense" kpe
        LEFT JOIN "Purchase" po ON po.id = kpe."purchaseId" AND ${sql.raw(liveAliasSqlText("po"))}
        WHERE kpe."productId" = p.id AND ${sql.raw(PRICING_OWN_PREDICATES)}
          AND coalesce(po.date, kpe.date) IS NOT NULL AND ${sql.raw(PRICING_PACK_COUNT)} > 0
        ORDER BY coalesce(po.date, kpe.date) DESC, kpe.id DESC
        LIMIT 1
      ) paid
      WHERE p.id = ANY(${uuidArrayParam(ids)}) AND ${sql.raw(liveAliasSqlText("p"))}
    `),
    latestPaidPriceRow,
  );
  return new Map(
    rows.map(({ productId: code, date, costMinor, quantity }) => [
      code,
      { date, price: costMinor / 100 / quantity, quantity },
    ]),
  );
}

const inventoryPaidLine = z.object({
  id: expenseId,
  shortcode: expenseShortcode,
  purchaseId: purchaseId.nullable(),
  productId,
  date: z.iso.date().nullable(),
  cost: z.number().nullable(),
  quantity: z.number().nullable(),
});

/**
 * Same-Product actual principal lines, including free acquisitions.
 * Keep measured receipts available as evidence with an unknown pack count.
 */
export const loadInventoryPaidLines = async (
  db: Database | DrizzleTransaction,
  ids: readonly ProductId[],
) => {
  if (ids.length === 0) return [];
  return projectionRows(
    await unwrapDb(db).execute(sql`
      SELECT kpe.id, kpe.shortcode, kpe."purchaseId", kpe."productId",
             coalesce(po.date, kpe.date)::text AS date,
             (kpe."costMinor" / 100.0)::double precision AS cost,
             ${sql.raw(PRICING_PACK_COUNT)} AS quantity
        FROM "Expense" kpe
        LEFT JOIN "Purchase" po ON po.id = kpe."purchaseId" AND ${sql.raw(liveAliasSqlText("po"))}
       WHERE kpe."productId" = ANY(${uuidArrayParam(ids)})
         AND ${sql.raw(ACTUAL_PRINCIPAL_PRODUCT_LINES)}
         AND (kpe."costMinor" IS NULL OR kpe."costMinor" >= 0)
         AND (kpe."productQuantity" IS NULL OR kpe."productQuantity" > 0)
    `),
    inventoryPaidLine,
  );
};

const PRICING_OWN_AGGREGATE = `SELECT ${PRICING_OWN_MEASURES}
    FROM "Expense" kpe
   WHERE kpe."productId" = ka."productId"
     AND ${PRICING_OWN_PREDICATES}`;

const PRICING_PROJECTION_FROM = kitProjectionFrom(PRICING_OWN_AGGREGATE);

// `abs`, because `productQuantity` is signed. The `cost > 0` filter above
// already excludes discards, but it does not stop a sign error on an
// acquisition row — and a negative `knownUnitCount` would divide the derived
// unit price negative, which flows straight through `InventoryEntry.valuation`
// into the location rollup.
const PROJECTED_KNOWN_COST = costWeighted(`"knownCost"`);
const PROJECTED_KNOWN_UNITS = unitWeighted(`"knownUnitCount"`);

/**
 * The blended aggregate per Product: its own acquisition rows PLUS its
 * share of every kit it is a live component of. The one query
 * behind both {@link loadProductPricing} and {@link loadExactPaidPrices},
 * so the two can never disagree about which Expense rows count.
 *
 * The two expense COUNTS stay own-only. They describe this product's own
 * data-entry debt — `partial` means "some of ITS lines lack a quantity" — and a
 * parent's lines are not this product's lines. A part that prices purely from
 * its kit therefore reports zero known lines beside a real derived price, which
 * is the honest reading: nothing was ever booked against it directly.
 */
const loadPricingAggregates = async (
  db: Database | DrizzleTransaction,
  ids: readonly ProductId[],
  options: { wholeCatalog?: boolean },
): Promise<
  Map<ProductId, PricingAggregate & { derivedPrice: number | null }>
> => {
  const query = sql`${kitAncestorCteSql(
    kitSeedForProductIds(ids, options.wholeCatalog ?? false),
    { costShares: true },
  )}
    SELECT ka.target AS "productId",
           ${sql.raw(serviceProductSqlText("ka.target"))} AS "service",
           ${sql.raw(PROJECTED_DERIVED_PRICE)} AS "derivedPrice",
           COALESCE(${sql.raw(PROJECTED_KNOWN_COST)}, 0)::double precision AS "knownCost",
           COALESCE(${sql.raw(PROJECTED_KNOWN_UNITS)}, 0)::double precision AS "knownUnitCount",
           COALESCE(${sql.raw(ownOnly(`"knownExpenseCount"`))}, 0)::int AS "knownExpenseCount",
           COALESCE(${sql.raw(ownOnly(`"unknownExpenseCount"`))}, 0)::int AS "unknownExpenseCount"
      ${sql.raw(PRICING_PROJECTION_FROM)}
     GROUP BY ka.target`;

  const rows = projectionRows(
    await unwrapDb(db).execute(query),
    pricingAggregateRowSchema.extend({ derivedPrice: z.number().nullable() }),
  );

  const aggregateById = new Map<
    ProductId,
    PricingAggregate & { derivedPrice: number | null }
  >();
  for (const { productId: id, ...rest } of rows) {
    aggregateById.set(id, rest);
  }
  return aggregateById;
};

/**
 * The saved Price that stands for a product when no purchase prices it: a real
 * price beats an estimate, then the newest wins. Only `each` prices name one
 * item. $0 is a real answer (free), so it is not filtered here.
 */
const SAVED_PRICE_ORDER = `spr."estimated", spr."seenOn" DESC, spr."id"`;
const savedPriceRows = `"Price" spr WHERE ${liveAliasSqlText("spr")} AND spr."amountUnit" = 'each'`;
const SAVED_EXACT_PRICE = `spr."priceMinor"::numeric / 100 / spr."amountValue"::numeric`;
const SAVED_UNIT_PRICE = `round(${SAVED_EXACT_PRICE}, 2)::double precision`;

const savedPriceRow = productRecordedPrice.extend({
  productId,
  seenOn: z.iso.date(),
  exactPrice: z.number(),
});

/** One winner per product, read apart from the kit walk so it adds one lookup. */
export const loadSavedPrices = async (
  db: Database | DrizzleTransaction,
  ids: readonly ProductId[],
): Promise<Map<ProductId, SavedPrice>> => {
  if (ids.length === 0) return new Map();
  const rows = projectionRows(
    await unwrapDb(db).execute(sql`
      SELECT DISTINCT ON (spr."productId") spr."productId", spr.shortcode AS id,
             ${sql.raw(SAVED_UNIT_PRICE)} AS price, spr."estimated",
             spr."seenOn"::text AS "seenOn",
             (${sql.raw(SAVED_EXACT_PRICE)})::double precision AS "exactPrice",
             (SELECT v.name FROM "Vendor" v WHERE v.id = spr."vendorId" AND ${notDeleted("v")}) AS seller
        FROM ${sql.raw(savedPriceRows)} AND spr."productId" = ANY(${uuidArrayParam(ids)})
       ORDER BY spr."productId", ${sql.raw(SAVED_PRICE_ORDER)}`),
    savedPriceRow,
  );
  return new Map(rows.map(({ productId: id, ...price }) => [id, price]));
};

const paidMeasuredRow = z.object({
  productId,
  unit: z.string().min(1),
  costMinor: z.number().positive(),
  quantity: z.number().positive(),
  receiptCount: z.number().int().positive(),
});

const savedMeasuredRow = z.object({
  productId,
  id: priceShortcode,
  price: z.number().nonnegative(),
  amountValue: z.number().positive(),
  amountUnit: z.string().min(1),
  estimated: z.boolean(),
  seenOn: z.iso.date(),
  seller: z.string().nullable(),
});

const measuredPriceRows = z.object({
  paid: z.array(paidMeasuredRow),
  saved: z.array(savedMeasuredRow),
});

/**
 * Measured (non-`each`) prices per Product, paid first then best saved per unit
 * ordered by {@link SAVED_PRICE_ORDER}. Services always yield `[]`.
 *
 * Paid: unrounded `sum(cost) / sum(mass in lb)` over the product's own weighed
 * acquisition lines (same predicates as per-each, no kit projection).
 * Saved: best live non-`each` `Price` per `amountUnit`, keeping original amount
 * and price.
 */
export const loadMeasuredPrices = async (
  db: Database | DrizzleTransaction,
  ids: readonly ProductId[],
): Promise<Map<ProductId, ProductMeasuredPrice[]>> => {
  const result = new Map<ProductId, ProductMeasuredPrice[]>(
    ids.map((id) => [id, []]),
  );
  if (ids.length === 0) return result;

  // One query for both, because detail pages price their products live.
  const [prices] = z.tuple([measuredPriceRows]).parse(
    await unwrapDb(db).execute(
      sql`
      SELECT
        (SELECT coalesce(json_agg(paid), '[]')
           FROM (
             SELECT kpe."productId",
                    kpe."productQuantityUnit" AS unit,
                    sum(kpe."costMinor")::double precision AS "costMinor",
                    sum(kpe."productQuantity")::double precision AS quantity,
                    count(*)::int AS "receiptCount"
               FROM "Expense" kpe
              WHERE kpe."productId" = ANY(${uuidArrayParam(ids)})
                AND ${sql.raw(PRICING_MEASURED_PREDICATES)}
              GROUP BY kpe."productId", kpe."productQuantityUnit"
           ) paid) AS paid,
        (SELECT coalesce(
                  json_agg(best ORDER BY best."estimated", best."seenOn" DESC, best."rowId"),
                  '[]')
           FROM (
             SELECT DISTINCT ON (spr."productId", spr."amountUnit")
                    spr."productId",
                    spr.shortcode AS id,
                    (spr."priceMinor"::numeric / 100)::double precision AS price,
                    spr."amountValue"::double precision AS "amountValue",
                    spr."amountUnit" AS "amountUnit",
                    spr."estimated",
                    spr."seenOn"::text AS "seenOn",
                    spr.id AS "rowId",
                    (SELECT v.name FROM "Vendor" v WHERE v.id = spr."vendorId" AND ${notDeleted("v")}) AS seller
               FROM "Price" spr
              WHERE ${sql.raw(liveAliasSqlText("spr"))}
                AND NOT ${sql.raw(serviceProductSqlText('spr."productId"'))}
                AND spr."amountUnit" <> 'each'
                AND spr."amountValue" > 0
                AND spr."priceMinor" >= 0
                AND spr."productId" = ANY(${uuidArrayParam(ids)})
              ORDER BY spr."productId", spr."amountUnit", ${sql.raw(SAVED_PRICE_ORDER)}
           ) best) AS saved`,
      "objects",
    ),
  );

  const paidTotals = new Map<
    ProductId,
    { costMinor: number; massLb: number; receiptCount: number }
  >();
  for (const row of prices.paid) {
    const massLb = wasm.mass_to_lb(row.quantity, row.unit);
    if (massLb === undefined || !Number.isFinite(massLb) || massLb <= 0)
      continue;
    const current = paidTotals.get(row.productId) ?? {
      costMinor: 0,
      massLb: 0,
      receiptCount: 0,
    };
    current.costMinor += row.costMinor;
    current.massLb += massLb;
    current.receiptCount += row.receiptCount;
    paidTotals.set(row.productId, current);
  }

  for (const [id, total] of paidTotals) {
    const rate = total.costMinor / 100 / total.massLb;
    if (total.costMinor > 0 && total.massLb > 0 && Number.isFinite(rate)) {
      result.get(id)?.push({
        price: rate,
        amount: { value: 1, unit: "lb" },
        basis: "paid",
        id: null,
        seller: null,
        seenOn: null,
        estimated: false,
        receiptCount: total.receiptCount,
      });
    }
  }

  for (const row of prices.saved) {
    result.get(row.productId)?.push({
      price: row.price,
      amount: { value: row.amountValue, unit: row.amountUnit },
      basis: "saved",
      id: row.id,
      seller: row.seller,
      seenOn: row.seenOn,
      estimated: row.estimated,
      receiptCount: null,
    });
  }

  return result;
};

/** Capture the same authoritative aggregate used to select the scalar price. */
export const loadProductPriceFacts = async (
  db: Database | DrizzleTransaction,
  products: ReadonlyArray<{ id: ProductId }>,
): Promise<ReadonlyMap<ProductId, z.output<typeof productPriceFacts>>> => {
  const ids = products.map((row) => row.id);
  const [aggregates, saved] = await Promise.all([
    loadPricingAggregates(db, ids, {}),
    loadSavedPrices(db, ids),
  ]);
  const measured = await loadMeasuredPrices(db, ids);
  return new Map(
    products.map((row) => {
      const { derivedPrice, ...aggregate } = aggregates.get(row.id) ?? {
        ...EMPTY_AGGREGATE,
        derivedPrice: null,
      };
      const recorded = saved.get(row.id) ?? null;
      return [
        row.id,
        productPriceFacts.parse({
          // Keep PostgreSQL decimal rounding identical to the previous publication.
          value: aggregate.service
            ? null
            : (derivedPrice ?? recorded?.price ?? null),
          evidence: {
            ...aggregate,
            service: aggregate.service ?? false,
            recordedPrice:
              aggregate.service || !recorded
                ? null
                : productRecordedPrice.parse(recorded),
            measuredPrices: aggregate.service
              ? []
              : (measured.get(row.id) ?? []),
          },
        }),
      ];
    }),
  );
};

/**
 * Batch-load the public pricing contract.
 *
 * `wholeCatalog` drops the id filter on the projection seed. Pass it only when
 * `products` already IS every live product: the returned map is still built
 * from `products`, so surplus aggregate rows are never looked up and the output
 * is identical either way. It exists because the coverage detector hands this
 * the entire catalog and the id list is then pure overhead.
 *
 * The aggregate is now a per-seed correlated lateral rather than one grouped
 * scan, because the kit walk has to evaluate it for a product's ANCESTORS too,
 * and those are not known until the recursion has run. That trades the
 * whole-catalog HashAggregate for one index scan per seed — the right trade for
 * the page-sized calls that dominate, and the reason `wholeCatalog` is now about
 * bind parameters rather than about plan shape.
 */
export const loadProductPricing = async (
  db: Database | DrizzleTransaction,
  products: ReadonlyArray<{ id: ProductId }>,
  options: { wholeCatalog?: boolean } = {},
): Promise<Map<ProductId, ProductPricing>> => {
  const ids = products.map((product) => product.id);
  if (ids.length === 0) return new Map();

  const [aggregateById, savedById, measuredById, charges] = await Promise.all([
    loadPricingAggregates(db, ids, options),
    loadSavedPrices(db, ids),
    loadMeasuredPrices(db, ids),
    unwrapDb(db).execute(
      sql`
      SELECT p."id" AS "productId",
        (avg(e."costMinor") FILTER (WHERE e."costMinor" > 0) / 100)::double precision AS average,
        count(*) FILTER (WHERE e."costMinor" > 0)::int AS count,
        ((array_agg(e."costMinor" ORDER BY e."date" DESC, e."id" DESC)
          FILTER (WHERE e."costMinor" > 0 AND e."date" IS NOT NULL))[1] / 100.0)::double precision AS latest
      FROM "Product" p
      LEFT JOIN "Expense" e ON e."productId" = p."id"
        AND ${notDeleted("e")} AND ${sql.raw(actualExpenseSql("e"))}
      WHERE p."id" = ANY(${uuidArrayParam(ids)})
        AND ${sql.raw(serviceProductSqlText('p."id"'))}
      GROUP BY p."id"
    `,
      "objects",
    ),
  ]);
  const chargeRows = z
    .array(
      z.object({
        productId,
        average: z.number().nullable(),
        count: z.number(),
        latest: z.number().nullable(),
      }),
    )
    .parse(charges);
  const chargeById = new Map(chargeRows.map((row) => [row.productId, row]));
  return new Map(
    products.map((product) => {
      const pricing = resolveProductPricing(
        aggregateById.get(product.id),
        savedById.get(product.id),
        measuredById.get(product.id) ?? [],
      );
      const charge = chargeById.get(product.id);
      if (charge) {
        const average = roundOrNull(charge.average);
        pricing.cost = {
          amount: average,
          label:
            average === null ? null : `${formatCurrency(average)} / charge`,
          explanation:
            "Average of positive actual Expense charges. Credits and unknown amounts are excluded. Charges may cover different periods, usage, or seats; this is not a monthly rate.",
          chargeCount: charge.count,
          latestCharge: charge.latest,
        };
      }
      return [product.id, pricing] satisfies [ProductId, ProductPricing];
    }),
  );
};

/**
 * What one unit cost, unrounded: this product's own purchases plus its share of
 * every kit, or null when nothing was bought. It never reads a typed-in or saved
 * price, because inventory value and kit savings report money spent.
 */
export const loadExactPaidPrices = async (
  db: Database | DrizzleTransaction,
  ids: readonly ProductId[],
): Promise<Map<ProductId, number | null>> => {
  if (ids.length === 0) return new Map();
  const aggregateById = await loadPricingAggregates(db, ids, {});
  return new Map(
    ids.map((id) => {
      const aggregate = aggregateById.get(id) ?? EMPTY_AGGREGATE;
      return [id, aggregate.service ? null : derivedPriceExact(aggregate)];
    }),
  );
};

export type EffectivePriceSnapshot = {
  value: number | null;
  measuredPrices: ProductMeasuredPrice[];
};

export const loadEffectiveProductPriceSnapshotsById = async (
  db: Database | DrizzleTransaction,
  ids: readonly ProductId[],
): Promise<Map<ProductId, EffectivePriceSnapshot>> => {
  if (ids.length === 0) return new Map();
  const rows = await unwrapDb(db)
    .select({ id: product.id })
    .from(product)
    .where(and(inArray(product.id, [...ids]), notDeleted(product)));
  const facts = await loadProductPriceFacts(db, rows);
  return new Map(
    rows.map((row) => {
      const fact = facts.get(row.id);
      return [
        row.id,
        {
          value: fact?.value ?? null,
          measuredPrices: fact?.evidence.measuredPrices ?? [],
        },
      ];
    }),
  );
};

export const loadEffectiveProductPricesById = async (
  db: Database | DrizzleTransaction,
  ids: readonly ProductId[],
): Promise<Map<ProductId, number | null>> => {
  const snapshots = await loadEffectiveProductPriceSnapshotsById(db, ids);
  return new Map([...snapshots].map(([id, snapshot]) => [id, snapshot.value]));
};

/** Ingredient identities whose recipe costs depend on these Products. */
export const loadIngredientIdsForProducts = async (
  db: Database,
  ids: readonly ProductId[],
): Promise<IngredientId[]> => {
  if (ids.length === 0) return [];
  const rows = await unwrapDb(db)
    .select({ ingredientId: product.ingredientId })
    .from(product)
    .where(
      and(
        inArray(product.id, [...ids]),
        isNotNull(product.ingredientId),
        notDeleted(product),
      ),
    );
  return rows.flatMap((row) =>
    row.ingredientId === null ? [] : [row.ingredientId],
  );
};

/** Divide, round to cents — shared by the sort twin and the filter twin below. */
const PROJECTED_DERIVED_PRICE = `CASE WHEN bool_or(${serviceProductSqlText("ka.target")}) THEN NULL ELSE round((${PROJECTED_KNOWN_COST} / NULLIF(${PROJECTED_KNOWN_UNITS}, 0))::numeric, 2)::double precision END`;

/** A member can establish price availability from a visible purchase of the
 * item or any live kit ancestor. Unknown quantities cannot produce a price. */
export function hasVisibleProductPrice(
  id: SQL,
  visible: (id: SQL, bookingCode: SQL) => SQL,
) {
  return sql`EXISTS (
    ${kitAncestorCteSql(sql`SELECT ${id}, ${id}, 1::numeric, 1::numeric, 0`)}
    SELECT FROM kit_anc ka JOIN "Expense" kpe ON kpe."productId" = ka."productId"
    WHERE ${notDeleted("kpe")} AND ${sql.raw(PRINCIPAL_PRODUCT_FACTS)} AND kpe."costMinor" > 0 AND ${sql.raw(PRICING_PACK_COUNT)} <> 0
      AND ${visible(sql`kpe."purchaseId"`, sql`kpe."bookingTransactionCode"`)}
  )`;
}

// Keep outer identifiers qualified and retain the id lookup's live-row rule.
const productTableName = getTableName(product);
const serviceProductRowSql = sql<boolean>`(${notDeleted(productTableName)} AND ${serviceCategorySql(sql`${sql.identifier(productTableName)}.${sql.identifier(product.categoryId.name)}`)})`;

/** One read precedence for the value, filters, sorting and filtered totals. */
export const productReadPriceSql: SQL = sql`CASE WHEN NOT ${serviceProductRowSql} THEN ${storedDerivedSql(
  "product",
  "price",
  product.id,
)} END`;

/** Cost sorting selects the same service snapshot or physical valuation as display. */
export const productReadCostSql: SQL = sql`CASE WHEN ${serviceProductRowSql}
  THEN ${storedDerivedSql("product", "cost", product.id)} ELSE ${productReadPriceSql} END`;

const productPriceSumSql = (whereClause: SQL | undefined): SQL<number> => sql`
  SELECT COALESCE(sum((${productReadPriceSql})::numeric), 0)::double precision AS "priceSum"
  FROM "Product" WHERE ${whereClause ?? sql`TRUE`}
    AND NOT ${serviceProductRowSql}`;

export const loadProductPriceSum = async (
  db: Database | DrizzleTransaction,
  whereClause: SQL | undefined,
): Promise<number> => {
  const rows = projectionRows(
    await unwrapDb(db).execute(productPriceSumSql(whereClause)),
    z.object({ priceSum: z.number() }),
  );
  return rows[0]?.priceSum ?? 0;
};

/** Inventory embeds use the same stored price snapshot as Product reads. */
export function storedEffectivePrice(
  stored: ReadonlyMap<string, ReadonlyMap<string, StoredDerivedRead>>,
  row: Pick<typeof product.$inferSelect, "id"> &
    Pick<RawProductOutput, "category">,
): number | null {
  return storedProductPrice(stored, {
    id: row.id,
    service: isServiceProductCategory(row.category),
  });
}

export function storedProductPrice(
  stored: ReadonlyMap<string, ReadonlyMap<string, StoredDerivedRead>>,
  row: Pick<typeof product.$inferSelect, "id"> & { service: boolean },
): number | null {
  if (row.service) return null;
  const read = stored.get(row.id)?.get("price");
  return read?.resultExists &&
    read.decision?.provenance &&
    read.decision.provenance.kind !== "own"
    ? z.number().nullable().parse(read.value)
    : null;
}

const storedPriceEvidenceMeasured = z.object({
  measuredPrices: z.array(productMeasuredPrice).nullish(),
});

/**
 * Measured prices stored in the `product.price` publication evidence.
 * Requires the caller to have opted into `includeEvidence: true` on
 * `loadStoredDerived`, and reads evidence even when scalar `value` is null.
 */
export function storedProductMeasuredPrices(
  stored: ReadonlyMap<string, ReadonlyMap<string, StoredDerivedRead>>,
  row: Pick<typeof product.$inferSelect, "id"> & { service: boolean },
): ProductMeasuredPrice[] {
  if (row.service) return [];
  const read = stored.get(row.id)?.get("price");
  if (
    !read?.resultExists ||
    !read.decision?.provenance ||
    read.decision.provenance.kind === "own"
  ) {
    return [];
  }
  const parsed = storedPriceEvidenceMeasured.safeParse(read.evidence);
  return parsed.success ? (parsed.data.measuredPrices ?? []) : [];
}
