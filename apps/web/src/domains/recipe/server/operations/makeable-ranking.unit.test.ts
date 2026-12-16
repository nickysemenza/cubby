import { describe, expect, it } from "vite-plus/test";

import {
  mealSuggestionFilters,
  suggestionsAtCoverage,
} from "~/domains/meal/ui/meal-search";

import {
  MAKEABLE_CANDIDATE_CAP,
  rankMakeableRecipes,
} from "./makeable-ranking";

/**
 * The Suggestions page fetches one unfiltered top-24 and narrows it per
 * readiness filter. That is only honest if it equals asking the server for
 * each filter. Synthetic pools; names stand in for the candidates' name order.
 */
type Scored = { recipeId: string; coverage: number };

const LIMIT = 24;
const coverages = [0, 0.25, 0.5, 0.5, 0.75, 1, 1] as const;

const pool = (size: number, coverageAt: (index: number) => number): Scored[] =>
  Array.from({ length: Math.min(size, MAKEABLE_CANDIDATE_CAP) }, (_, i) => ({
    recipeId: `R${String(i).padStart(3, "0")}`,
    coverage: coverageAt(i),
  }));

const pools: [string, number, (index: number) => number][] = [
  ["empty", 0, () => 0],
  ["499 mixed", 499, (i) => coverages[(i * 7) % coverages.length]!],
  ["500 mixed", 500, (i) => coverages[(i * 5) % coverages.length]!],
  ["501 mixed", 501, (i) => coverages[(i * 3) % coverages.length]!],
  ["700 all equal", 700, () => 0.5],
  // Ties straddle the 24 cut-off at every threshold.
  ["ties at the cut", 60, (i) => (i < 20 ? 1 : i < 40 ? 0.5 : 0.25)],
  ["30 ready", 120, (i) => (i % 4 === 0 ? 1 : 0.6)],
];

describe("makeable ranking", () => {
  it.each(pools)(
    "filters one unfiltered read like the server (%s)",
    (_label, size, coverageAt) => {
      const scored = pool(size, coverageAt);
      const shared = rankMakeableRecipes(scored, size, { limit: LIMIT });

      for (const { minCoverage } of mealSuggestionFilters) {
        const server = rankMakeableRecipes(scored, size, {
          minCoverage,
          limit: LIMIT,
        });
        expect(suggestionsAtCoverage(shared.recipes, minCoverage)).toEqual(
          server.recipes,
        );
        expect(shared.truncated).toBe(server.truncated);
      }
    },
  );

  it("keeps name order among equal coverage", () => {
    const { recipes } = rankMakeableRecipes(
      pool(700, () => 0.5),
      700,
      {
        limit: LIMIT,
      },
    );
    expect(recipes.map((r) => r.recipeId)).toEqual(
      pool(LIMIT, () => 0.5).map((r) => r.recipeId),
    );
  });

  it.each([
    [0, false],
    [499, false],
    [500, false],
    [501, true],
  ])("discloses the cap for %i candidates", (count, truncated) => {
    const result = rankMakeableRecipes(
      pool(count, () => 0),
      count,
      {
        minCoverage: 1,
        limit: LIMIT,
      },
    );
    // No recipe reaches Ready, yet a capped pool still says so.
    expect(result).toEqual({
      recipes: [],
      truncated,
      candidateCap: MAKEABLE_CANDIDATE_CAP,
    });
  });
});
