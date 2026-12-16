import type {
  PlotCompareMode,
  PlotGranularity,
  PlotMetricDescriptor,
  PlotSeriesOut,
  PlotSeriesRequest,
} from "@cubby/schemas/plot";

import type { AuthenticatedOperationContext } from "~/server/operation-runtime/operation.server";

import type { TimeSpine } from "./spine";

export interface PlotSourceContext {
  operationContext: AuthenticatedOperationContext;
  dateFrom: string;
  dateTo: string;
  granularity: PlotGranularity;
  compare: PlotCompareMode;
  compareRange: { dateFrom: string; dateTo: string } | null;
  spine: TimeSpine;
  compareSpine: TimeSpine | null;
  request: PlotSeriesRequest;
  requestId: string;
  descriptor: PlotMetricDescriptor;
  seriesIndex: number;
  queryCache: Map<string, Promise<unknown>>;
}

export interface PlotSourceResult {
  series: PlotSeriesOut[];
  warnings: string[];
}

export type PlotSourceRunner = (
  ctx: PlotSourceContext,
) => Promise<PlotSourceResult>;

export function memoizePlotQuery<T>(
  ctx: PlotSourceContext,
  key: string,
  load: () => Promise<T>,
): Promise<T> {
  const cached = ctx.queryCache.get(key);
  if (cached) return cached as Promise<T>;
  const pending = Promise.resolve().then(load);
  ctx.queryCache.set(key, pending);
  return pending;
}

export function plotSeries(
  ctx: PlotSourceContext,
  fields: Pick<PlotSeriesOut, "values" | "total" | "count"> &
    Partial<PlotSeriesOut>,
): PlotSeriesOut {
  const d = ctx.descriptor;
  return {
    id: ctx.requestId,
    requestId: ctx.requestId,
    metric: d.id,
    label: d.label,
    unit: d.unit,
    missingPolicy: d.missingPolicy,
    aggregation: d.defaultAggregation,
    role: "named",
    rank: ctx.seriesIndex,
    additive: d.additive,
    countNoun: d.countNoun,
    semanticTone: null,
    breakdownKey: null,
    breakdownLabel: null,
    emoji: null,
    compareValues: null,
    compareTotal: null,
    drill: null,
    ...fields,
  };
}

export function sumNumbers(values: readonly (number | null)[]): number {
  let sum = 0;
  for (const v of values) {
    if (v !== null && Number.isFinite(v)) sum += v;
  }
  return sum;
}

export function round2(value: number): number {
  return Math.round(value * 100) / 100;
}
