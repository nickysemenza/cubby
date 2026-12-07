import type { ProblemSource } from "@cubby/schemas/entity-definitions/problems/problem-query";

import type { ProductConversionCoverageFreshness } from "~/server/domains/product/repo/conversion-coverage";
import type { DiagnosticRunOptions } from "~/server/generic/problems/service/problem-diagnostics.service";

export const PROBLEM_SAMPLE_SIZE = 12;
type ListRow = { id: string };
export type ProblemRunStatus =
  | { state: "healthy" }
  | {
      state: "stale";
      message: string;
      projection?: ProductConversionCoverageFreshness;
    }
  | {
      state: "unavailable";
      message: string;
      projection?: ProductConversionCoverageFreshness;
    };

/** The exact count describes the population, never the selected rows' length. */
export type ProblemRunResult = {
  data: ListRow[];
  items: readonly unknown[];
  count: number;
  source: ProblemSource;
  status: ProblemRunStatus;
};

export type ProblemRunOptions = {
  mode?: "sample" | "count";
  pageIndex?: number;
  sampleSize?: number;
  diagnostic?: DiagnosticRunOptions;
  projectionFreshness?: ProductConversionCoverageFreshness;
  fields?: readonly string[];
};
