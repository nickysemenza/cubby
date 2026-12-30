import type { CatalogCells } from "@cubby/schemas/catalog-table";
import { expenseEconomicRoleSchema } from "@cubby/schemas/expense-fields";
import type {
  PlotCatalogSpecTable,
  PlotSeriesRequest,
} from "@cubby/schemas/plot";
import { sql } from "drizzle-orm";

import { catalogValue } from "~/domains/product/catalog-value";
import { purchasedWeightLb } from "~/domains/product/purchased-weight";
import { PRICING_OWN_PREDICATES } from "~/domains/product/server/repo/acquisition-lines";
import {
  catalogCellText,
  currentCatalogCellsSql,
} from "~/domains/product/server/repo/catalog-table-cells";
import { SIZE_COLUMN_KEY } from "~/domains/product/server/repo/catalog-tables-plan";
import { formatCount } from "~/lib/number-format";
import { actualExpenseSql, notDeleted } from "~/server/db/helpers/predicates";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { constraintViolation } from "~/server/errors/app-error";

import { foldBucketedFacts, OTHER_BUCKET, ROLLUP_BUCKET } from "../fold";
import { bucketKeyForDate, pairCompareValues, type TimeSpine } from "../spine";
import {
  memoizePlotQuery,
  plotSeries,
  sumNumbers,
  type PlotSourceContext,
  type PlotSourceResult,
} from "../types";

type CatalogSpec = NonNullable<PlotSeriesRequest["catalogSpec"]>;

type PurchasedExpenseRow = {
  day: string;
  name: string;
  notes: string | null;
  productQuantity: number | null;
  productQuantityUnit: string | null;
  size: string | null;
  cells: CatalogCells;
};

const MAX_LINES = 50_000;

export async function readPlotCatalogSpecs(
  context: PlotSourceContext["operationContext"],
): Promise<PlotCatalogSpecTable[]> {
  const { rows } = await repositoryQueries(context.db)
    .execute<PlotCatalogSpecTable>(sql`
    SELECT category.shortcode AS "categoryId", tbl.title, category.name AS "categoryName", tbl.columns
    FROM "CatalogTable" tbl
    INNER JOIN "ProductCategory" category
      ON category.id = tbl."categoryId" AND ${notDeleted("category")}
    WHERE jsonb_array_length(tbl.columns) > 0
      AND NOT EXISTS (
        SELECT 1 FROM "CatalogTable" duplicate
        WHERE duplicate."categoryId" = tbl."categoryId"
          AND duplicate.title = tbl.title AND duplicate.id <> tbl.id
      )
    ORDER BY category.name, tbl.position, tbl.title, tbl.id
  `);
  return rows;
}

async function resolveCatalogTable(
  ctx: PlotSourceContext,
): Promise<string | null> {
  const { catalogSpec, filters } = ctx.request;
  const filter = filters?.catalogSpec;
  const spec = catalogSpec ?? filter;
  if (!spec) return null;

  const { categoryId, tableTitle } = spec;
  const table = await memoizePlotQuery(
    ctx,
    JSON.stringify(["purchased-catalog-table", categoryId, tableTitle]),
    async () => {
      const { rows } = await repositoryQueries(ctx.operationContext.db)
        .execute<{ id: string; columns: { key: string }[] }>(sql`
          SELECT tbl.id, tbl.columns FROM "CatalogTable" tbl
          INNER JOIN "ProductCategory" category
            ON category.id = tbl."categoryId" AND ${notDeleted("category")}
          WHERE category.shortcode = ${categoryId} AND tbl.title = ${tableTitle}
          LIMIT 2
        `);
      if (rows.length !== 1) {
        constraintViolation(
          "Choose a catalog table with a unique title in its product category.",
        );
      }
      return rows[0]!;
    },
  );
  for (const column of [catalogSpec?.columnKey, filter?.columnKey]) {
    if (column && !table.columns.some(({ key }) => key === column)) {
      constraintViolation("Choose an existing column in the catalog table.");
    }
  }
  return table.id;
}

async function readPurchasedLines(
  ctx: PlotSourceContext,
  dateFrom: string,
  dateTo: string,
): Promise<PurchasedExpenseRow[]> {
  const { filters, catalogSpec } = ctx.request;
  return memoizePlotQuery(
    ctx,
    JSON.stringify(["purchased-lines", dateFrom, dateTo, filters, catalogSpec]),
    async () => {
      const db = repositoryQueries(ctx.operationContext.db);
      const tableId = await resolveCatalogTable(ctx);
      const { rows } = await db.execute<PurchasedExpenseRow>(sql`
        SELECT kpe.date::text AS day, kpe.name, kpe.notes,
          kpe."productQuantity"::double precision AS "productQuantity",
          kpe."productQuantityUnit", p.size, ${currentCatalogCellsSql} AS cells
        FROM "Expense" kpe
        LEFT JOIN "Product" p ON p.id = kpe."productId" AND ${notDeleted("p")}
        LEFT JOIN "ProductCatalogEntry" entry ON entry."productId" = p.id
        ${tableId ? sql`INNER JOIN "CatalogTable" tbl ON tbl.id = entry."tableId" AND tbl."categoryId" = p."categoryId" AND tbl.id = ${tableId}::uuid` : sql``}
        LEFT JOIN "ProductCategory" category
          ON category.id = p."categoryId" AND ${notDeleted("category")}
        WHERE ${sql.raw(PRICING_OWN_PREDICATES)}
          AND kpe.date BETWEEN ${dateFrom}::date AND ${dateTo}::date
          AND kpe."economicRole" = ${expenseEconomicRoleSchema.enum.vendor}
          AND kpe."offsetsExpenseId" IS NULL
          AND NOT EXISTS (
            SELECT 1 FROM "Expense" reversal
            WHERE reversal."offsetsExpenseId" = kpe.id
              AND ${notDeleted("reversal")}
              AND ${sql.raw(actualExpenseSql("reversal"))}
          )
          AND (kpe."purchaseId" IS NOT NULL OR kpe."productId" IS NOT NULL)
          ${tableId ? sql`AND category.id IS NOT NULL` : sql``}
          ${filters?.product ? sql`AND p.shortcode = ${filters.product}` : sql``}
          ${filters?.productCategory ? sql`AND category.shortcode = ${filters.productCategory}` : sql``}
        LIMIT ${MAX_LINES + 1}
      `);
      if (rows.length > MAX_LINES) {
        constraintViolation(
          "This purchased weight query covers more than 50,000 expense lines in one period. Shorten the date range or filter by product or product category.",
        );
      }
      return rows;
    },
  );
}

function specValue(row: PurchasedExpenseRow, spec: CatalogSpec): string | null {
  const text = catalogCellText(row, spec.columnKey);
  return text ? catalogValue(spec.columnKey, text) || null : null;
}

interface WeightBucket {
  pounds: number;
  known: number;
  unknown: number;
}

function emptyBucket(): WeightBucket {
  return { pounds: 0, known: 0, unknown: 0 };
}

function emptyBuckets(length: number): WeightBucket[] {
  return Array.from({ length }, emptyBucket);
}

function bucketPurchasedWeights(
  rows: PurchasedExpenseRow[],
  spine: TimeSpine,
  request: PlotSeriesRequest,
  granularity: PlotSourceContext["granularity"],
) {
  const total = emptyBuckets(spine.buckets.length);
  const groups = new Map<
    string,
    {
      label: string;
      missing: boolean;
      buckets: Map<number, WeightBucket>;
      count: number;
    }
  >();
  const filter = request.filters?.catalogSpec;
  const filterValue =
    filter?.value == null ? null : catalogValue(filter.columnKey, filter.value);

  for (const row of rows) {
    if (filter && specValue(row, filter) !== filterValue) continue;
    const index = spine.indexByKey.get(bucketKeyForDate(row.day, granularity));
    if (index === undefined) continue;
    const weight = purchasedWeightLb({
      name: row.name,
      notes: row.notes,
      productQuantity: row.productQuantity,
      productQuantityUnit: row.productQuantityUnit,
      size: catalogCellText(row, SIZE_COLUMN_KEY),
    });
    const buckets = [total[index]!];
    const spec = request.catalogSpec;
    if (spec) {
      const value = specValue(row, spec);
      const key = JSON.stringify([
        spec.categoryId,
        spec.tableTitle,
        spec.columnKey,
        value,
      ]);
      let group = groups.get(key);
      if (!group) {
        group = {
          label: value ?? "Missing catalog value",
          missing: value === null,
          buckets: new Map(),
          count: 0,
        };
        groups.set(key, group);
      }
      const existing = group.buckets.get(index);
      const bucket = existing ?? emptyBucket();
      if (!existing) group.buckets.set(index, bucket);
      group.count++;
      buckets.push(bucket);
    }
    for (const bucket of buckets) {
      if (weight === null) {
        bucket.unknown++;
      } else {
        bucket.known++;
        bucket.pounds += weight;
      }
    }
  }
  return { total, groups };
}

type BucketedWeights = ReturnType<typeof bucketPurchasedWeights>;

function lineCounts(buckets: WeightBucket[]): number[] {
  return buckets.map(({ known, unknown }) => known + unknown);
}

/** Fold by purchased line count so groups with entirely unknown weights can still be ranked. */
function lineCountFacts({ total, groups }: BucketedWeights) {
  const count = sumNumbers(lineCounts(total));
  return {
    bucketTotals: [count],
    count,
    groups: [...groups].map(([key, { label, missing, count }]) => ({
      key,
      label,
      values: [count],
      count,
      resolution: missing ? ("unresolved" as const) : undefined,
    })),
  };
}

function remainingBuckets(period: BucketedWeights, kept: ReadonlySet<string>) {
  const remaining = emptyBuckets(period.total.length);
  for (const [key, { buckets }] of period.groups) {
    if (kept.has(key)) continue;
    buckets.forEach((bucket, i) => {
      const combined = remaining[i]!;
      combined.pounds += bucket.pounds;
      combined.known += bucket.known;
      combined.unknown += bucket.unknown;
    });
  }
  return remaining;
}

function namedBuckets(period: BucketedWeights, key: string) {
  const buckets = period.groups.get(key)?.buckets;
  return Array.from(
    { length: period.total.length },
    (_, i) => buckets?.get(i) ?? emptyBucket(),
  );
}

function summarizeBuckets(buckets: WeightBucket[], unknownMetric: boolean) {
  const unknownCounts = buckets.map(({ unknown }) => unknown);
  const knownCounts = buckets.map(({ known }) => known);
  const values = unknownMetric
    ? unknownCounts
    : buckets.map(({ known, pounds }) => (known > 0 ? pounds : null));
  return {
    values,
    knownCounts,
    unknownCounts,
    unknownCount: sumNumbers(unknownCounts),
    total:
      unknownMetric || values.some((value) => value !== null)
        ? sumNumbers(values)
        : null,
    count: sumNumbers(lineCounts(buckets)),
  };
}

function weightSeries(
  ctx: PlotSourceContext,
  current: WeightBucket[],
  previous: WeightBucket[] | null,
) {
  const unknownMetric =
    ctx.request.metric === "expense.purchased_weight_unknown_count";
  const now = summarizeBuckets(current, unknownMetric);
  const prior = previous && summarizeBuckets(previous, unknownMetric);
  const eligibleCounts = lineCounts(current);
  const sampleCounts = unknownMetric ? eligibleCounts : now.knownCounts;
  return plotSeries(ctx, {
    values: now.values,
    total: now.total,
    compareTotal: prior?.total ?? null,
    compareValues: prior && pairCompareValues(prior.values, current.length),
    count: now.count,
    meta: {
      sampleCounts,
      sampleCount: sumNumbers(sampleCounts),
      eligibleCounts,
      unknownCount: now.unknownCount,
      unknownCounts: now.unknownCounts,
      compareUnknownCount: prior?.unknownCount,
      compareUnknownCounts: prior
        ? (pairCompareValues(prior.unknownCounts, current.length) ?? undefined)
        : undefined,
      quality: unknownMetric
        ? undefined
        : current.map(({ known, unknown }) =>
            known ? (unknown ? "partial" : "observed") : "missing",
          ),
    },
  });
}

export async function runPurchasedWeightPlotSource(
  ctx: PlotSourceContext,
): Promise<PlotSourceResult> {
  const [currentRows, previousRows] = await Promise.all([
    readPurchasedLines(ctx, ctx.dateFrom, ctx.dateTo),
    ctx.compareRange && ctx.compareSpine
      ? readPurchasedLines(
          ctx,
          ctx.compareRange.dateFrom,
          ctx.compareRange.dateTo,
        )
      : null,
  ]);
  const current = bucketPurchasedWeights(
    currentRows,
    ctx.spine,
    ctx.request,
    ctx.granularity,
  );
  const previous =
    previousRows && ctx.compareSpine
      ? bucketPurchasedWeights(
          previousRows,
          ctx.compareSpine,
          ctx.request,
          ctx.granularity,
        )
      : null;

  const summary = weightSeries(ctx, current.total, previous?.total ?? null);
  const series = [summary];
  if (ctx.request.catalogSpec) {
    const folded = foldBucketedFacts(
      lineCountFacts(current),
      previous && lineCountFacts(previous),
      ctx.request.topN ?? 7,
      "sum",
    );
    const kept = new Set(folded.map(({ group }) => group.key));
    if (
      (folded.length + 1) *
        (current.total.length + (previous?.total.length ?? 0)) >
      100_000
    ) {
      constraintViolation(
        "This catalog breakdown exceeds 100,000 values. Choose a shorter period, fewer groups or a coarser interval.",
      );
    }
    const groups = folded.map(({ group }, rank) => {
      const other = group.key === OTHER_BUCKET;
      const currentBuckets = other
        ? remainingBuckets(current, kept)
        : namedBuckets(current, group.key);
      const previousBuckets = previous
        ? other
          ? remainingBuckets(previous, kept)
          : namedBuckets(previous, group.key)
        : null;
      return {
        ...weightSeries(ctx, currentBuckets, previousBuckets),
        id: `${ctx.requestId}:${group.key}`,
        role: other
          ? ("other" as const)
          : (group.resolution ?? ("named" as const)),
        rank,
        label: group.label,
        breakdownKey: group.key,
        breakdownLabel: group.label,
        path: [
          {
            dimension: "catalogSpec" as const,
            key: group.key,
            label: group.label,
          },
        ],
      };
    });
    Object.assign(summary, {
      id: `${ctx.requestId}:${ROLLUP_BUCKET}`,
      role: "rollup",
      breakdownKey: ROLLUP_BUCKET,
      breakdownLabel: "Total",
    });
    series.unshift(...groups);
  }

  const { unknownCount = 0, compareUnknownCount } = summary.meta!;
  const currentCoverage = `${formatCount(unknownCount)} of ${formatCount(summary.count ?? 0)}`;
  const priorCoverage =
    compareUnknownCount === undefined
      ? ""
      : ` (${formatCount(compareUnknownCount)} in the comparison period)`;
  return {
    series,
    warnings:
      ctx.request.metric === "expense.purchased_weight"
        ? [
            `Unknown purchased weight on ${currentCoverage} lines${priorCoverage}.`,
          ]
        : [],
  };
}
