import type {
  PlotCompareMode,
  PlotGranularity,
  PlotMetricDescriptor,
  PlotSeriesOut,
  PlotSeriesRequest,
} from "@cubby/schemas/plot";

import type { AuthenticatedOperationContext } from "~/server/operation-runtime/operation.server";

import type { TimeSpine } from "./spine";

export const PLOT_PALETTE_TOKENS = [
  "var(--chart-1)",
  "var(--chart-2)",
  "var(--chart-3)",
  "var(--chart-4)",
  "var(--chart-5)",
  "var(--chart-6)",
  "var(--chart-7)",
  "var(--chart-8)",
] as const;

export function paletteTokenAt(index: number): string {
  return PLOT_PALETTE_TOKENS[
    ((index % PLOT_PALETTE_TOKENS.length) + PLOT_PALETTE_TOKENS.length) %
      PLOT_PALETTE_TOKENS.length
  ]!;
}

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
}

export interface PlotSourceResult {
  series: PlotSeriesOut[];
  warnings: string[];
}

export function averageNumbers(values: readonly (number | null)[]): number | null {
  let sum = 0;
  let count = 0;
  for (const v of values) {
    if (v !== null && Number.isFinite(v)) {
      sum += v;
      count += 1;
    }
  }
  if (count === 0) return null;
  return Math.round((sum / count) * 100) / 100;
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
