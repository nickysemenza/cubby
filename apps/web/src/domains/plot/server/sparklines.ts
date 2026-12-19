import {
  PLOT_METRIC_BY_ID,
  type PlotSparklinesInput,
  type PlotSparklinesOutput,
} from "@cubby/schemas/plot";
import { runPurpose } from "@cubby/schemas/run-fields";
import { parseShortcode } from "@cubby/schemas/values/shortcode";
import { and, inArray, or, sql } from "drizzle-orm";
import { z } from "zod";

import { householdLocalDate } from "~/lib/household-date";
import { columnArrayParam } from "~/server/db/helpers/array-param";
import { getDb } from "~/server/db/helpers/core";
import { loadEntityScaffold } from "~/server/entity-kernel/plugins";
import { createAppError } from "~/server/errors/app-error";
import { SHORTCODE_TABLE } from "~/server/generated/shortcode-tables.gen";
import type { AuthenticatedOperationContext } from "~/server/operation-runtime/operation.server";

import { DIRECT_PARENT_BUCKET } from "./money-reconcile";
import { readEntitySparklineBuckets } from "./sources/entity-measures";
import {
  readExactCategorySparklineBuckets,
  readExpenseSparklineBuckets,
} from "./sources/expense";
import { bucketKeyForDate, buildTimeSpine } from "./spine";
import { round2, type PlotSourceContext } from "./types";

const dimensionEntities = {
  spendingCategory: "spendingCategory",
  vendor: "vendor",
  accountId: "financialAccount",
  project: "project",
  beneficiary: "ledgerParty",
  funder: "ledgerParty",
} as const;
const uuid = z.uuid();

async function resolveSparklineKeys(
  context: AuthenticatedOperationContext,
  dimension: PlotSparklinesInput["dimension"],
  ids: readonly string[],
): Promise<Map<string, string>> {
  if (dimension === "purpose")
    return new Map(
      ids.flatMap((id) => (runPurpose.safeParse(id).success ? [[id, id]] : [])),
    );

  const entity = dimensionEntities[dimension];
  const codes = new Map(
    ids.flatMap((id) => {
      const code = parseShortcode(id);
      return code?.type === entity ? [[id, code.shortcode]] : [];
    }),
  );
  const uuids = ids
    .filter((id) => uuid.safeParse(id).success)
    .map((id) => id.toLowerCase());
  if (codes.size === 0 && uuids.length === 0) return new Map();

  const { db, actorContext, usdaClient } = context;
  const reader = { actor: actorContext, usdaClient };
  const scaffold = await loadEntityScaffold(entity);
  const listContext = (
    await scaffold.context(db, { filters: {}, readIntent: "count" })
  ).withReader(reader);
  const table = SHORTCODE_TABLE[entity];
  const rows = await getDb(db)
    .select({ id: table.id, code: table.shortcode })
    .from(table)
    .where(
      and(
        scaffold.where({}, { context: listContext }),
        or(
          codes.size > 0
            ? inArray(table.shortcode, [...codes.values()])
            : undefined,
          uuids.length > 0
            ? sql`${table.id} = ANY(${columnArrayParam(uuids)})`
            : undefined,
        ),
      ),
    );
  const byId = new Map<string, string>(rows.map(({ id, code }) => [id, code]));
  const allowed = new Set(rows.map(({ code }) => code));
  return new Map(
    ids.flatMap((id) => {
      const key = byId.get(id.toLowerCase()) ?? codes.get(id);
      return key && allowed.has(key) ? [[id, key]] : [];
    }),
  );
}

export function summarizeSparkline(
  values: (number | null)[],
): PlotSparklinesOutput["seriesById"][string] {
  const sorted = values
    .flatMap((value) => (value === null ? [] : [value]))
    .sort((a, b) => a - b);
  const midpoint = (sorted.length - 1) / 2;
  const latest = values.at(-1) ?? null;
  const prior = values.at(-2) ?? null;
  return {
    values,
    total: sorted.reduce((sum, value) => sum + value, 0),
    min: sorted[0] ?? null,
    p50: sorted.length
      ? (sorted[Math.floor(midpoint)]! + sorted[Math.ceil(midpoint)]!) / 2
      : null,
    max: sorted.at(-1) ?? null,
    latest,
    priorPeriodDeltaPct:
      latest !== null && prior !== null && prior !== 0
        ? round2(((latest - prior) / Math.abs(prior)) * 100)
        : null,
  };
}

export async function executePlotSparklines(
  operationContext: AuthenticatedOperationContext,
  input: PlotSparklinesInput,
): Promise<PlotSparklinesOutput> {
  const { metric, dimension, granularity, filters } = input;
  const descriptor = PLOT_METRIC_BY_ID.get(metric);
  if (
    !descriptor ||
    Object.entries(filters ?? {}).some(
      ([key, value]) =>
        value !== undefined &&
        !descriptor.supportedFilters.includes(key as never),
    )
  ) {
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      `Unsupported filters for ${metric}`,
    );
  }
  const asOfDate = householdLocalDate();
  const spine = buildTimeSpine(
    input.dateFrom,
    input.dateTo,
    granularity,
    asOfDate,
  );
  const categoryParent =
    dimension === "spendingCategory" && input.ids.includes(DIRECT_PARENT_BUCKET)
      ? filters?.spendingCategoryParent
      : undefined;
  const resolved = await resolveSparklineKeys(
    operationContext,
    dimension,
    categoryParent ? [...input.ids, categoryParent] : input.ids,
  );
  if (categoryParent && resolved.has(categoryParent)) {
    resolved.set(DIRECT_PARENT_BUCKET, DIRECT_PARENT_BUCKET);
    if (!input.ids.includes(categoryParent)) resolved.delete(categoryParent);
  }
  const keys = [...new Set(resolved.values())];
  const ctx: PlotSourceContext = {
    operationContext,
    request: { metric, groupBy: dimension, filters },
    descriptor,
    dateFrom: spine.effectiveDateFrom,
    dateTo: spine.effectiveDateTo,
    granularity,
    spine,
    compare: "none",
    compareRange: null,
    compareSpine: null,
    requestId: "sparkline",
    seriesIndex: 0,
    queryCache: new Map(),
  };

  const values = new Map(
    keys.map((key) => [
      key,
      Array<number | null>(spine.buckets.length).fill(null),
    ]),
  );
  const read =
    input.categoryMode === "exact"
      ? readExactCategorySparklineBuckets
      : descriptor.source === "expense"
        ? readExpenseSparklineBuckets
        : readEntitySparklineBuckets;
  const rows = keys.length ? await read(ctx, keys) : [];
  for (const { key, day, value } of rows) {
    const points = values.get(key);
    const index = spine.indexByKey.get(bucketKeyForDate(day, granularity));
    if (points && index !== undefined) points[index] = value;
  }
  const seriesByKey = new Map(
    [...values].map(([key, points]) => [key, summarizeSparkline(points)]),
  );
  return {
    asOfDate,
    buckets: spine.buckets,
    unit: descriptor.unit,
    seriesById: Object.fromEntries(
      [...resolved].map(([id, key]) => [id, seriesByKey.get(key)!]),
    ),
  };
}
