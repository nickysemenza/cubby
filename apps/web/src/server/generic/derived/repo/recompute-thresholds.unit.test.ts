import { describe, expect, it } from "vite-plus/test";

import { summarizeDerivedRecompute } from "~/domains/work/server/repo/kernel-diagnostics";
import { mealDecisionTotalsTables } from "~/server/generic/derived/service/catch-up";

import {
  ANALYTICS_FRESHNESS_WARNING_MS,
  DRAIN_LAG_ERROR_MS,
  DRAIN_LAG_WARNING_MS,
  evaluateFreshnessHealth,
  evaluateSweepFreshnessHealth,
  freshnessWarningMs,
  isSearchSweepTarget,
  pendingTableFreshnessLane,
  SEARCH_FRESHNESS_WARNING_MS,
  SWEEP_ERROR_MS,
  SWEEP_WARNING_MS,
} from "./recompute-thresholds";

describe("derived recompute freshness thresholds", () => {
  it("calibrates search freshness disclosure at 30s and analytics at 5m", () => {
    expect(SEARCH_FRESHNESS_WARNING_MS).toBe(30_000);
    expect(ANALYTICS_FRESHNESS_WARNING_MS).toBe(300_000);
    expect(DRAIN_LAG_WARNING_MS).toBe(300_000);
    expect(SWEEP_WARNING_MS).toBe(300_000);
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

  it("evaluates both running and waiting sweeps against lane thresholds", () => {
    expect(
      evaluateSweepFreshnessHealth({
        target: "project.searchDocument",
        oldestAgeMs: 29_999,
        running: true,
      }),
    ).toBe("ok");
    expect(
      evaluateSweepFreshnessHealth({
        target: "project.searchDocument",
        oldestAgeMs: 30_000,
        running: true,
      }),
    ).toBe("warning");
    expect(
      evaluateSweepFreshnessHealth({
        target: "project.searchDocument",
        oldestAgeMs: SWEEP_ERROR_MS,
        running: true,
      }),
    ).toBe("warning");
    expect(
      evaluateSweepFreshnessHealth({
        target: "project.searchDocument",
        oldestAgeMs: SWEEP_ERROR_MS,
        running: false,
      }),
    ).toBe("error");

    expect(
      evaluateSweepFreshnessHealth({
        target: "project.rollups",
        oldestAgeMs: 299_999,
        running: true,
      }),
    ).toBe("ok");
    expect(
      evaluateSweepFreshnessHealth({
        target: "project.rollups",
        oldestAgeMs: 300_000,
        running: true,
      }),
    ).toBe("warning");
    expect(
      evaluateSweepFreshnessHealth({
        target: "project.rollups",
        oldestAgeMs: 300_000,
        running: false,
      }),
    ).toBe("warning");
    expect(
      evaluateSweepFreshnessHealth({
        target: "project.rollups",
        oldestAgeMs: SWEEP_ERROR_MS,
        running: false,
      }),
    ).toBe("error");
  });

  it("surfaces known failures immediately in both threshold evaluation and kernel diagnostics summary", () => {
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

    const baseGate = {
      nowMs: 1_000_000,
      quietHoursUntilMs: null,
      gates: [],
      jobs: [],
      activeSlots: {},
      sweeps: [],
    };

    const withRunningSearchSweep = summarizeDerivedRecompute(
      {
        pending: [],
        sweeps: [
          {
            target: "project.searchDocument",
            requests: 1,
            oldestAgeMs: 45_000,
          },
        ],
        draining: false,
      },
      {
        ...baseGate,
        sweeps: [
          {
            pool: "derived_target:project.searchDocument",
            startedAtMs: 955_000,
            pages: 2,
            phase: null,
            processed: 50,
            updatedAtMs: 999_000,
          },
        ],
      },
    );
    expect(withRunningSearchSweep.health).toBe("warning");

    const withFailedJob = summarizeDerivedRecompute(
      { pending: [], sweeps: [], draining: false },
      {
        ...baseGate,
        jobs: [
          {
            jobKey: "derived-rebuild",
            lastSlot: "2026-10-10",
            lastStartedAtMs: 900_000,
            lastFinishedAtMs: 905_000,
            lastStatus: "error",
            lastError: "synthetic failure",
            updatedAtMs: 905_000,
          },
        ],
      },
    );
    expect(withFailedJob.health).toBe("warning");
    expect(withFailedJob.summary).toContain("1 derived job failed");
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

  it("includes recipe costing tables in meal decision totals catch-up fence", () => {
    const tables = mealDecisionTotalsTables();
    expect(tables).toEqual(
      expect.arrayContaining([
        "MealRecipe",
        "Recipe",
        "RecipeSection",
        "RecipeSectionIngredient",
        "RecipeSectionIngredientOption",
        "Ingredient",
        "Product",
        "ProductUnitMapping",
        "EntityExternalId",
      ]),
    );
  });
});
