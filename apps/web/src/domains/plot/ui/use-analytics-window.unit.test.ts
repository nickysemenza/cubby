import { describe, expect, it } from "vite-plus/test";

import { ALL_TIME_SEARCH_VALUE } from "./plot-format";
import {
  matchAnalyticsRange,
  resolveAnalyticsWindow,
  suggestAnalyticsGranularity,
} from "./use-analytics-window";

const TODAY = "2026-06-15";

describe("shared analytics window", () => {
  it("matches YTD and All presets from stored values", () => {
    expect(matchAnalyticsRange({ from: "2026-01-01" }, TODAY)).toBe("ytd");
    expect(matchAnalyticsRange({ from: ALL_TIME_SEARCH_VALUE }, TODAY)).toBe(
      "all",
    );
    expect(
      matchAnalyticsRange({ from: "2026-01-01", to: "2026-03-01" }, TODAY),
    ).toBe("");
  });

  it("resolves custom spans with inclusive day counts", () => {
    const resolved = resolveAnalyticsWindow(
      { from: "2026-06-01", to: "2026-06-10" },
      "1y",
      TODAY,
    );
    expect(resolved).toMatchObject({
      isAllTime: false,
      dateFrom: "2026-06-01",
      dateTo: "2026-06-10",
      spanDays: 10,
      range: "",
    });
  });

  it("resolves day-based presets and defaults against the supplied day", () => {
    expect(matchAnalyticsRange({ from: "2026-05-17" }, TODAY)).toBe("30d");
    expect(resolveAnalyticsWindow({}, { days: 30 }, TODAY)).toMatchObject({
      dateFrom: "2026-05-17",
      dateTo: TODAY,
      spanDays: 30,
    });
  });

  it("suggests days, then weeks, then months as the span grows", () => {
    expect(suggestAnalyticsGranularity(30)).toBe("day");
    expect(suggestAnalyticsGranularity(90)).toBe("week");
    expect(suggestAnalyticsGranularity(365)).toBe("month");
  });
});
