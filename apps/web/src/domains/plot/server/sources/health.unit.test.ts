import { PLOT_METRIC_BY_ID } from "@cubby/schemas/plot";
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
  expect(
    result.series.find((s) => s.breakdownKey === "asleepUnspecified"),
  ).toMatchObject({
    values: [0, null],
    compareValues: [2, null],
    compareTotal: 2,
    meta: { sampleCounts: [1, 0] },
  });
  expect(result.series.some((s) => s.breakdownKey === "awake")).toBe(false);
});
