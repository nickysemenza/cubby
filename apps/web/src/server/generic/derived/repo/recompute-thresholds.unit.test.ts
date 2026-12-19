import { describe, expect, it } from "vite-plus/test";

import {
  ANALYTICS_FRESHNESS_WARNING_MS,
  DRAIN_LAG_ERROR_MS,
  DRAIN_LAG_WARNING_MS,
  evaluateFreshnessHealth,
  freshnessWarningMs,
  isSearchSweepTarget,
  pendingTableFreshnessLane,
  SEARCH_FRESHNESS_WARNING_MS,
} from "./recompute-thresholds";

describe("derived recompute freshness thresholds", () => {
  it("calibrates search freshness disclosure at 30s and analytics at 5m", () => {
    expect(SEARCH_FRESHNESS_WARNING_MS).toBe(30_000);
    expect(ANALYTICS_FRESHNESS_WARNING_MS).toBe(300_000);
    expect(DRAIN_LAG_WARNING_MS).toBe(300_000);
    expect(freshnessWarningMs("search")).toBe(30_000);
    expect(freshnessWarningMs("analytics")).toBe(300_000);

    expect(
      evaluateFreshnessHealth({ oldestAgeMs: 29_999, lane: "search" }),
    ).toBe("ok");
    expect(
      evaluateFreshnessHealth({ oldestAgeMs: 30_000, lane: "search" }),
    ).toBe("warning");

    expect(
      evaluateFreshnessHealth({ oldestAgeMs: 299_999, lane: "analytics" }),
    ).toBe("ok");
    expect(
      evaluateFreshnessHealth({ oldestAgeMs: 300_000, lane: "analytics" }),
    ).toBe("warning");

    expect(
      evaluateFreshnessHealth({
        oldestAgeMs: DRAIN_LAG_ERROR_MS,
        lane: "search",
      }),
    ).toBe("error");
    expect(
      evaluateFreshnessHealth({
        oldestAgeMs: DRAIN_LAG_ERROR_MS,
        lane: "analytics",
      }),
    ).toBe("error");
  });

  it("surfaces known failures immediately regardless of pending age", () => {
    expect(
      evaluateFreshnessHealth({
        oldestAgeMs: 0,
        lane: "search",
        hasKnownFailure: true,
      }),
    ).toBe("warning");
    expect(
      evaluateFreshnessHealth({
        oldestAgeMs: 0,
        lane: "analytics",
        hasKnownFailure: true,
      }),
    ).toBe("warning");
  });

  it("classifies search-feeding tables and targets separately from analytics-only work", () => {
    expect(pendingTableFreshnessLane("Project")).toBe("search");
    expect(pendingTableFreshnessLane("Product")).toBe("search");
    expect(pendingTableFreshnessLane("ExpenseAttribution")).toBe("analytics");
    expect(pendingTableFreshnessLane("Email")).toBe("analytics");

    expect(isSearchSweepTarget("project.searchDocument")).toBe(true);
    expect(isSearchSweepTarget("search.project")).toBe(true);
    expect(isSearchSweepTarget("project.rollups")).toBe(false);
  });
});
