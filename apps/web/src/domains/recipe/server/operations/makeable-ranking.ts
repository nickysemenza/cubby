/** Ranking scores a bounded pool of non-sub-recipe candidates, by name. */
export const MAKEABLE_CANDIDATE_CAP = 500;

/**
 * The makeable answer for one scored candidate pool: recipes at or above the
 * coverage floor, highest coverage first (a stable sort, so ties keep the
 * pool's name order), cut to the limit. `truncated` admits that recipes past
 * the cap were never scored, whether or not any of them would have matched.
 */
export const rankMakeableRecipes = <T extends { coverage: number }>(
  scored: readonly T[],
  candidateCount: number,
  input: { minCoverage?: number | undefined; limit: number },
) => ({
  recipes: scored
    .filter((recipe) => recipe.coverage >= (input.minCoverage ?? 0))
    .sort((a, b) => b.coverage - a.coverage)
    .slice(0, input.limit),
  truncated: candidateCount > MAKEABLE_CANDIDATE_CAP,
  candidateCap: MAKEABLE_CANDIDATE_CAP,
});
