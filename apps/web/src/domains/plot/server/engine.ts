import type { LedgerPartyShortcode } from "@cubby/schemas/identifiers";
import {
  PLOT_METRIC_BY_ID,
  PLOT_METRICS,
  PLOT_PRESETS,
  type PlotCatalogOutput,
  type PlotQueryInput,
  type PlotQueryOutput,
  type PlotSeriesOut,
} from "@cubby/schemas/plot";

import { archiveMember } from "~/domains/health/server/repo/archive";
import { AppError } from "~/server/errors/app-error";
import type { AuthenticatedOperationContext } from "~/server/operation-runtime/operation.server";

import { runAiPlotSource } from "./sources/ai";
import {
  runCoachingPlotSource,
  type LoadCoachingOverview,
} from "./sources/coaching";
import { runEntityPlotSource } from "./sources/entity";
import { runExpensePlotSource } from "./sources/expense";
import { runHealthPlotSource } from "./sources/health";
import { buildTimeSpine, computeCompareRange } from "./spine";
import type { PlotSourceContext, PlotSourceResult } from "./types";

async function runWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = Array<R>(items.length);
  let nextIndex = 0;

  const runner = async () => {
    while (nextIndex < items.length) {
      const current = nextIndex++;
      results[current] = await worker(items[current]!, current);
    }
  };

  const workers = Array.from({ length: Math.min(limit, items.length) }, () =>
    runner(),
  );
  await Promise.all(workers);
  return results;
}

function dispatchSource(
  ctx: PlotSourceContext,
  loadCoachingOverview: LoadCoachingOverview,
): Promise<PlotSourceResult> {
  const metric = ctx.request.metric;
  if (metric.startsWith("spending_")) return runExpensePlotSource(ctx);
  if (metric.startsWith("coaching_")) {
    return runCoachingPlotSource(ctx, loadCoachingOverview);
  }
  if (metric.startsWith("health_")) return runHealthPlotSource(ctx);
  if (metric.startsWith("ai_")) return runAiPlotSource(ctx);
  return runEntityPlotSource(ctx);
}

function isAuthRefusal(error: unknown): boolean {
  return (
    error instanceof AppError &&
    (error.code === "FORBIDDEN" || error.code === "UNAUTHORIZED")
  );
}

/**
 * Check whether the caller has Health read access without throwing on denied
 * callers (e.g., an MCP client without a HealthClientGrant still sees Finance,
 * Shipments, Kitchen, Household, Garden, and System metrics in `plot.catalog`).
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
  input?: { member?: LedgerPartyShortcode },
): Promise<PlotCatalogOutput> {
  const healthAuthorized = await checkHealthAuthorized(context, input?.member);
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
  const compareRange =
    rawCompareRange && compareSpine
      ? {
          dateFrom: compareSpine.effectiveDateFrom,
          dateTo: compareSpine.effectiveDateTo,
        }
      : null;

  const warnings: string[] = [];
  if (spine.truncated) {
    warnings.push(
      `Time range truncated to latest ${spine.buckets.length} ${input.granularity} buckets (${effectiveDateFrom} – ${effectiveDateTo}).`,
    );
  }

  const concurrency = context.actorContext.channel === "mcp" ? 1 : 2;
  let firstAuthError: unknown = null;
  let succeededCount = 0;

  const results = await runWithConcurrency(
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

      if (req.groupBy && !descriptor.supportedGroupBys.includes(req.groupBy)) {
        return {
          series: [],
          warnings: [
            `Metric ${req.metric} does not support groupBy=${req.groupBy}.`,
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

      const sourceCtx: PlotSourceContext = {
        operationContext: context,
        dateFrom: effectiveDateFrom,
        dateTo: effectiveDateTo,
        granularity: input.granularity,
        compare: input.compare,
        compareRange,
        spine,
        compareSpine,
        request: req,
        requestId: req.seriesKey ?? `s${idx}`,
        descriptor,
        seriesIndex: idx,
      };
      try {
        const res = await dispatchSource(sourceCtx, deps.loadCoachingOverview);
        succeededCount += 1;
        return res;
      } catch (error) {
        if (isAuthRefusal(error)) {
          firstAuthError ??= error;
          return {
            series: [],
            warnings: [
              `Access denied for ${descriptor.label}: ${error instanceof Error ? error.message : "Health access required."}`,
            ],
          };
        }
        throw error;
      }
    },
  );

  if (succeededCount === 0 && firstAuthError) {
    throw firstAuthError;
  }

  const series: PlotSeriesOut[] = [];
  for (const res of results) {
    series.push(...res.series);
    warnings.push(...res.warnings);
  }

  return {
    dateFrom: effectiveDateFrom,
    dateTo: effectiveDateTo,
    granularity: input.granularity,
    compare: input.compare,
    compareRange,
    buckets: spine.buckets,
    series,
    warnings,
  };
}
