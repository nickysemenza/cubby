import type { LedgerPartyShortcode } from "@cubby/schemas/identifiers";
import {
  evaluatePlotFormulas,
  PLOT_METRIC_BY_ID,
  PLOT_METRICS,
  PLOT_PRESETS,
  type PlotCatalogOutput,
  type PlotQueryInput,
  type PlotQueryOutput,
  type PlotSeriesOut,
  type PlotSourceId,
} from "@cubby/schemas/plot";

import { readUnmatchedSpending } from "~/domains/financial-transaction/server/repo/financial-transaction";
import { personalNormal } from "~/domains/health/health-normals";
import { archiveMember } from "~/domains/health/server/repo/archive";
import { mapConcurrently } from "~/lib/concurrency-limiter";
import { householdLocalDate } from "~/lib/household-date";
import { AppError, constraintViolation } from "~/server/errors/app-error";
import type { AuthenticatedOperationContext } from "~/server/operation-runtime/operation.server";

import { runAiPlotSource } from "./sources/ai";
import {
  runCoachingPlotSource,
  type LoadCoachingOverview,
} from "./sources/coaching";
import { runEntityPlotSource } from "./sources/entity-measures";
import { runExpensePlotSource } from "./sources/expense";
import { runHealthPlotSource } from "./sources/health";
import { readPlotCatalogSpecs } from "./sources/purchased-weight";
import { runShipmentPlotSource } from "./sources/shipment";
import { runUtilityPlotSource } from "./sources/utility";
import { buildTimeSpine, computeCompareRange } from "./spine";
import type {
  PlotSourceContext,
  PlotSourceResult,
  PlotSourceRunner,
} from "./types";

function isAuthRefusal(error: unknown): error is AppError {
  return (
    error instanceof AppError &&
    (error.code === "FORBIDDEN" || error.code === "UNAUTHORIZED")
  );
}

/**
 * Check whether the caller has Health read access without throwing on denied
 * callers (e.g., delegated background runs still see Finance, Shipments,
 * Kitchen, Household, Garden, and System metrics in `plot.catalog`).
 */
async function checkHealthAuthorized(
  context: AuthenticatedOperationContext,
  member?: LedgerPartyShortcode,
): Promise<boolean> {
  try {
    await archiveMember(context, member);
    return true;
  } catch (error) {
    if (isAuthRefusal(error)) return false;
    throw error;
  }
}

export async function getPlotCatalog(
  context: AuthenticatedOperationContext,
  input?: { member?: LedgerPartyShortcode; includeCatalogSpecs?: boolean },
): Promise<PlotCatalogOutput> {
  const [healthAuthorized, catalogSpecTables] = await Promise.all([
    checkHealthAuthorized(context, input?.member),
    input?.includeCatalogSpecs ? readPlotCatalogSpecs(context) : undefined,
  ]);
  const metrics = healthAuthorized
    ? [...PLOT_METRICS]
    : PLOT_METRICS.filter((m) => !m.requiresHealthAccess);

  const allowedIds = new Set(metrics.map((m) => m.id));
  const presets = PLOT_PRESETS.filter((preset) =>
    preset.series.every((s) => allowedIds.has(s.metric)),
  );

  return {
    metrics,
    presets,
    healthAuthorized,
    ...(catalogSpecTables && { catalogSpecTables }),
  };
}

function findFirstPopulatedBucketIndex(
  bucketCount: number,
  series: readonly PlotSeriesOut[],
): number | null {
  for (let i = 0; i < bucketCount; i++) {
    // Rollups can contain activity outside the displayed groups.
    for (const s of series) {
      if (s.meta?.unknownCounts?.[i] || s.meta?.compareUnknownCounts?.[i])
        return i;
      const v = s.values[i];
      if (v === null || v === undefined || !Number.isFinite(v)) continue;
      if (s.missingPolicy === "zero" && v === 0) continue;
      return i;
    }
  }
  return null;
}

/**
 * Trim leading empty buckets (e.g. for "All time" queries) so charts begin at
 * the earliest bucket with actual data and report the true `dateFrom`.
 */
export function trimLeadingEmptyBuckets(input: {
  buckets: PlotQueryOutput["buckets"];
  series: PlotSeriesOut[];
  dateFrom: string;
}): {
  buckets: PlotQueryOutput["buckets"];
  series: PlotSeriesOut[];
  dateFrom: string;
} {
  const firstIdx = findFirstPopulatedBucketIndex(
    input.buckets.length,
    input.series,
  );
  if (firstIdx === null || firstIdx <= 0) {
    return {
      buckets: input.buckets,
      series: input.series,
      dateFrom: input.dateFrom,
    };
  }
  const buckets = input.buckets.slice(firstIdx);
  const series = input.series.map((s) => ({
    ...s,
    values: s.values.slice(firstIdx),
    meta: s.meta && {
      ...s.meta,
      sampleCounts: s.meta.sampleCounts?.slice(firstIdx),
      unknownCounts: s.meta.unknownCounts?.slice(firstIdx),
      compareUnknownCounts: s.meta.compareUnknownCounts?.slice(firstIdx),
      dayMasks: s.meta.dayMasks?.slice(firstIdx),
      eligibleCounts: s.meta.eligibleCounts?.slice(firstIdx),
      quality: s.meta.quality?.slice(firstIdx),
    },
    compareValues: s.compareValues ? s.compareValues.slice(firstIdx) : null,
  }));
  return {
    buckets,
    series,
    dateFrom: buckets[0]?.start ?? input.dateFrom,
  };
}

/**
 * Unified multi-domain plotting engine.
 *
 * Bounds sub-query concurrency to 1 on MCP and 2 on HTTP/web to respect the
 * Worker's Postgres socket budget (`db-runtime-resolver.ts`).
 */
export async function executePlotQuery(
  context: AuthenticatedOperationContext,
  input: PlotQueryInput,
  deps: { loadCoachingOverview: LoadCoachingOverview },
): Promise<PlotQueryOutput> {
  const spine = buildTimeSpine(input.dateFrom, input.dateTo, input.granularity);
  const effectiveDateFrom = spine.effectiveDateFrom;
  const effectiveDateTo = spine.effectiveDateTo;

  const rawCompareRange = computeCompareRange(
    effectiveDateFrom,
    effectiveDateTo,
    input.compare,
    input.granularity,
  );
  const compareSpine = rawCompareRange
    ? buildTimeSpine(
        rawCompareRange.dateFrom,
        rawCompareRange.dateTo,
        input.granularity,
      )
    : null;
  const compareRange = compareSpine
    ? {
        dateFrom: compareSpine.effectiveDateFrom,
        dateTo: compareSpine.effectiveDateTo,
      }
    : null;

  // Count plotted values across both windows before any source loads. Grouped
  // charts reserve space for the rollup, unknown and remaining groups.
  const windowSize = spine.buckets.length + (compareSpine?.buckets.length ?? 0);
  const seriesBudget = input.series.reduce((total, request) => {
    if (request.metric === "health.sleep_stages") return total + 5;
    return (
      total +
      (request.groupBy || request.dimensions ? (request.topN ?? 7) + 3 : 1)
    );
  }, 0);
  if (seriesBudget * windowSize > 100_000) {
    constraintViolation(
      "This chart could exceed 100,000 values. Choose a shorter period, fewer groups or a coarser interval.",
    );
  }

  const warnings: string[] = [];
  const queryCache = new Map<string, Promise<unknown>>();
  const sources: Record<PlotSourceId, PlotSourceRunner> = {
    entity: runEntityPlotSource,
    expense: runExpensePlotSource,
    shipment: runShipmentPlotSource,
    health: runHealthPlotSource,
    coaching: (ctx) => runCoachingPlotSource(ctx, deps.loadCoachingOverview),
    utility: runUtilityPlotSource,
    ai: runAiPlotSource,
  };

  const concurrency = context.actorContext.channel === "mcp" ? 1 : 2;
  const deniedRequestIds = new Set<string>();
  const authRefusal: { firstError?: AppError } = {};
  let succeededCount = 0;

  const results = await mapConcurrently(
    input.series,
    concurrency,
    async (req, idx): Promise<PlotSourceResult> => {
      const descriptor = PLOT_METRIC_BY_ID.get(req.metric);
      if (!descriptor) {
        return {
          series: [],
          warnings: [`Unknown metric: ${req.metric}`],
        };
      }

      if (!descriptor.supportedGranularities.includes(input.granularity)) {
        return {
          series: [],
          warnings: [
            `Metric ${req.metric} does not support granularity=${input.granularity} (supported: ${descriptor.supportedGranularities.join(", ")}).`,
          ],
        };
      }

      const groups = req.dimensions ?? (req.groupBy ? [req.groupBy] : []);
      const unsupportedGroup = groups.find(
        (group) => !descriptor.supportedGroupBys.includes(group),
      );
      if (unsupportedGroup) {
        return {
          series: [],
          warnings: [
            `Metric ${req.metric} does not support groupBy=${unsupportedGroup}.`,
          ],
        };
      }

      if (req.filters) {
        const unsupported = Object.entries(req.filters)
          .filter(([, value]) => value !== undefined)
          .map(([key]) => key)
          .filter((key) => !descriptor.supportedFilters.includes(key as never));
        if (unsupported.length > 0) {
          return {
            series: [],
            warnings: [
              `Metric ${req.metric} does not support filter(s): ${unsupported.join(", ")}.`,
            ],
          };
        }
      }

      const compareUnsupported =
        input.compare !== "none" && !descriptor.supportsCompare;
      const compareWarnings = compareUnsupported
        ? [`Metric ${req.metric} does not support compare=${input.compare}.`]
        : [];
      const sourceCtx: PlotSourceContext = {
        operationContext: context,
        dateFrom: effectiveDateFrom,
        dateTo: effectiveDateTo,
        granularity: input.granularity,
        compare: compareUnsupported ? "none" : input.compare,
        compareRange: compareUnsupported ? null : compareRange,
        spine,
        compareSpine: compareUnsupported ? null : compareSpine,
        request: {
          ...req,
          ...(groups.length === 1
            ? { groupBy: groups[0], dimensions: undefined }
            : {}),
          ...(input.exactPivot && groups.length ? { topN: 10_000 } : {}),
        },
        requestId: req.seriesKey ?? `s${idx}`,
        descriptor,
        seriesIndex: idx,
        queryCache,
      };
      try {
        const res = await sources[descriptor.source](sourceCtx);
        succeededCount += 1;
        return {
          series: res.series,
          warnings: [...compareWarnings, ...res.warnings],
        };
      } catch (error) {
        if (isAuthRefusal(error)) {
          deniedRequestIds.add(sourceCtx.requestId);
          authRefusal.firstError ??= error;
          return {
            series: [],
            warnings: [
              ...compareWarnings,
              `Access denied for ${descriptor.label}: ${error.message}`,
            ],
          };
        }
        throw error;
      }
    },
  );

  if (succeededCount === 0 && authRefusal.firstError) {
    throw authRefusal.firstError;
  }

  const rawSeries: PlotSeriesOut[] = [];
  for (const res of results) {
    if (
      (rawSeries.length + res.series.length + (input.formulas?.length ?? 0)) *
        windowSize >
      100_000
    ) {
      constraintViolation(
        "This result exceeds 100,000 values. Use a shorter period, fewer groups or a coarser interval.",
      );
    }
    rawSeries.push(...res.series);
    warnings.push(...res.warnings);
  }

  if (
    compareSpine &&
    compareSpine.buckets.length !== spine.buckets.length &&
    rawSeries.some((s) => s.compareTotal !== null)
  ) {
    warnings.push(
      "The periods have different numbers of calendar buckets. Compare the period totals instead of individual points.",
    );
  }

  const trimmed = input.trimLeadingEmpty
    ? trimLeadingEmptyBuckets({
        buckets: spine.buckets,
        series: rawSeries,
        dateFrom: effectiveDateFrom,
      })
    : {
        buckets: spine.buckets,
        series: rawSeries,
        dateFrom: effectiveDateFrom,
      };

  // Trimming empty buckets cannot establish coverage before the query boundary.
  if (spine.truncated) {
    const hint =
      input.granularity === "day"
        ? " Switch to Week or Month for earlier history."
        : input.granularity === "week"
          ? " Switch to Month for earlier history."
          : "";
    warnings.unshift(
      `Time range truncated to latest ${spine.buckets.length} ${input.granularity} buckets (${effectiveDateFrom} – ${effectiveDateTo}).${hint}`,
    );
  }

  const hasActiveFilters = (
    filters: PlotQueryInput["series"][number]["filters"],
  ): boolean =>
    Boolean(
      filters &&
      Object.values(filters).some((value) =>
        Array.isArray(value) ? value.length > 0 : value !== undefined,
      ),
    );

  const today = householdLocalDate();
  let unmatchedSpending: PlotQueryOutput["unmatchedSpending"];
  if (
    input.includeUnmatchedSpending &&
    input.series.some(
      (s) =>
        s.metric === "expense.spending_net" && !hasActiveFilters(s.filters),
    )
  ) {
    unmatchedSpending = await readUnmatchedSpending(
      context.db,
      trimmed.dateFrom,
      effectiveDateTo,
    );
  }
  return {
    ...(unmatchedSpending && { unmatchedSpending }),
    dateFrom: trimmed.dateFrom,
    dateTo: effectiveDateTo,
    granularity: input.granularity,
    compare: input.compare,
    compareRange,
    buckets: trimmed.buckets,
    series: trimmed.series.map((series) => {
      if (
        input.granularity !== "day" ||
        (series.metric !== "health.resting_hr" &&
          series.metric !== "health.hrv")
      )
        return series;
      const normal = personalNormal(series.values, trimmed.buckets);
      return normal ? { ...series, personalNormal: normal } : series;
    }),
    formulas: input.formulas?.length
      ? evaluatePlotFormulas(input.formulas, {
          bucketCount: trimmed.buckets.length,
          granularity: input.granularity,
          series: trimmed.series.map((series) => ({
            ...series,
            meta: {
              ...series.meta,
              quality: trimmed.buckets.map((bucket, i) => {
                const supplied = series.meta?.quality?.[i];
                if (series.values[i] == null || supplied === "missing")
                  return "missing" as const;
                if (bucket.start > today) return "projected" as const;
                if (supplied && supplied !== "observed") return supplied;
                return bucket.isPartial ||
                  bucket.start < effectiveDateFrom ||
                  bucket.end > effectiveDateTo
                  ? ("partial" as const)
                  : ("observed" as const);
              }),
            },
          })),
          deniedRequestIds,
        })
      : undefined,
    warnings,
  };
}
