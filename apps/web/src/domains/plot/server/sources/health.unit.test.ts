import {
  evaluatePlotFormula,
  PLOT_METRIC_BY_ID,
  type PlotFormulaRequest,
} from "@cubby/schemas/plot";
import { expect, it } from "vite-plus/test";

import { householdDateTime } from "~/lib/household-date";
import type { AuthenticatedOperationContext } from "~/server/operation-runtime/operation.server";

import { aggregateSleepByWakeDate } from "../sleep-aggregation";
import { buildTimeSpine } from "../spine";
import { runHealthPlotSource } from "./health";

it("retains prior-only stages and distinguishes a measured zero from a missing night", async () => {
  const queryCache = new Map<string, Promise<unknown>>();
  queryCache.set(
    JSON.stringify(["health-member", undefined]),
    Promise.resolve({ id: "member" }),
  );
  const current = { dateFrom: "2026-03-03", dateTo: "2026-03-04" };
  const previous = { dateFrom: "2026-03-01", dateTo: "2026-03-02" };
  for (const range of [current, previous]) {
    const nights = aggregateSleepByWakeDate(
      [
        {
          start: householdDateTime(range.dateFrom, 60),
          end: householdDateTime(range.dateFrom, 180),
          label: range === previous ? "asleepUnspecified" : "asleepCore",
        },
      ],
      range,
    );
    queryCache.set(
      JSON.stringify(["health-sleep", "member", range.dateFrom, range.dateTo]),
      Promise.resolve(nights),
    );
  }
  const metric = "health.sleep_stages";
  const result = await runHealthPlotSource({
    operationContext: {} as AuthenticatedOperationContext,
    ...current,
    granularity: "day",
    compare: "previous_period",
    compareRange: previous,
    spine: buildTimeSpine(current.dateFrom, current.dateTo, "day"),
    compareSpine: buildTimeSpine(previous.dateFrom, previous.dateTo, "day"),
    request: { metric, groupBy: "sleepStage" },
    requestId: "stages",
    descriptor: PLOT_METRIC_BY_ID.get(metric)!,
    seriesIndex: 0,
    queryCache,
  });
  const unspecified = result.series.find(
    (s) => s.breakdownKey === "asleepUnspecified",
  );
  expect(unspecified).toMatchObject({
    values: [0, null],
    compareValues: [2, null],
    compareTotal: 2,
    meta: { sampleCounts: [1, 0] },
  });
  expect(unspecified?.meta?.dayMasks).toBeUndefined();
  expect(result.series.some((s) => s.breakdownKey === "awake")).toBe(false);
});

it("emits aligned weekly dayMasks for sleep stages and duration so REM % total succeeds", async () => {
  const queryCache = new Map<string, Promise<unknown>>();
  queryCache.set(
    JSON.stringify(["health-member", undefined]),
    Promise.resolve({ id: "member" }),
  );
  // Two ISO weeks: 2026-01-05..2026-01-11 (Mon + Wed) and 2026-01-12..2026-01-18 (Tue).
  const range = { dateFrom: "2026-01-05", dateTo: "2026-01-18" };
  const nights = aggregateSleepByWakeDate(
    [
      // Mon Jan 5: 1h REM + 7h Core = 8h asleep
      {
        start: householdDateTime("2026-01-05", 60),
        end: householdDateTime("2026-01-05", 120),
        label: "asleepREM",
      },
      {
        start: householdDateTime("2026-01-05", 120),
        end: householdDateTime("2026-01-05", 540),
        label: "asleepCore",
      },
      // Wed Jan 7: 1h REM + 7h Core = 8h asleep
      {
        start: householdDateTime("2026-01-07", 60),
        end: householdDateTime("2026-01-07", 120),
        label: "asleepREM",
      },
      {
        start: householdDateTime("2026-01-07", 120),
        end: householdDateTime("2026-01-07", 540),
        label: "asleepCore",
      },
      // Tue Jan 13: 4h REM + 4h Core = 8h asleep
      {
        start: householdDateTime("2026-01-13", 60),
        end: householdDateTime("2026-01-13", 300),
        label: "asleepREM",
      },
      {
        start: householdDateTime("2026-01-13", 300),
        end: householdDateTime("2026-01-13", 540),
        label: "asleepCore",
      },
    ],
    range,
  );
  queryCache.set(
    JSON.stringify(["health-sleep", "member", range.dateFrom, range.dateTo]),
    Promise.resolve(nights),
  );

  const spine = buildTimeSpine(range.dateFrom, range.dateTo, "week");
  const stagesRes = await runHealthPlotSource({
    operationContext: {} as AuthenticatedOperationContext,
    ...range,
    granularity: "week",
    compare: "none",
    compareRange: null,
    spine,
    compareSpine: null,
    request: { metric: "health.sleep_stages", groupBy: "sleepStage" },
    requestId: "stages",
    descriptor: PLOT_METRIC_BY_ID.get("health.sleep_stages")!,
    seriesIndex: 0,
    queryCache,
  });
  const durationRes = await runHealthPlotSource({
    operationContext: {} as AuthenticatedOperationContext,
    ...range,
    granularity: "week",
    compare: "none",
    compareRange: null,
    spine,
    compareSpine: null,
    request: { metric: "health.sleep_duration" },
    requestId: "asleep",
    descriptor: PLOT_METRIC_BY_ID.get("health.sleep_duration")!,
    seriesIndex: 1,
    queryCache,
  });

  const expectedMasks = [(1 << 0) | (1 << 2), 1 << 1];
  const rem = stagesRes.series.find((s) => s.breakdownKey === "asleepREM")!;
  const asleep = durationRes.series[0]!;
  expect(rem.meta?.dayMasks).toEqual(expectedMasks);
  expect(asleep.meta?.dayMasks).toEqual(expectedMasks);

  const remShareReq: PlotFormulaRequest = {
    id: "rem-share",
    label: "REM share",
    expression: {
      nodes: [
        { op: "ref", requestId: "stages", breakdownKey: "asleepREM" },
        { op: "ref", requestId: "asleep" },
        {
          op: "ratio",
          numerator: 0,
          denominator: 1,
          mode: "ratio_of_sums",
          scale: "percent",
        },
      ],
    },
  };
  const out = evaluatePlotFormula(remShareReq, {
    bucketCount: spine.buckets.length,
    granularity: "week",
    series: [...stagesRes.series, asleep],
  });
  // Total REM = 6h over 3 nights (avg 2h), total asleep = 24h (avg 8h) -> 25%.
  expect(out.values).toEqual([12.5, 50]);
  expect(out.total).toBeCloseTo(25, 5);
  expect(out.formula.warnings).toEqual([]);
});
