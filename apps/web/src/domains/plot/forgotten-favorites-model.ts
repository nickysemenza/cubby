import type {
  PlotFoodFavoriteItem,
  PlotForgottenBucket,
  PlotForgottenFavorites,
} from "@cubby/schemas/plot";

type Criteria = PlotForgottenFavorites["criteria"];

export function forgottenFavoriteCriteria(
  defaults: Criteria,
  override?: Partial<Criteria>,
): Criteria {
  return {
    maxRank: override?.maxRank ?? defaults.maxRank,
    minDaysSinceEaten:
      override?.minDaysSinceEaten ?? defaults.minDaysSinceEaten,
    minComparisons: override?.minComparisons ?? defaults.minComparisons,
  };
}

export function classifyForgottenFavorite(
  item: PlotFoodFavoriteItem,
  criteria: PlotForgottenFavorites["criteria"],
): PlotForgottenBucket | "outside_rank_cutoff" | "below_min_comparisons" {
  if (item.rank > criteria.maxRank) return "outside_rank_cutoff";
  if (item.mealHistoryStatus !== "dated") return item.mealHistoryStatus;
  if (
    item.daysSinceLastEaten === null ||
    item.daysSinceLastEaten < criteria.minDaysSinceEaten
  )
    return "recent";
  return item.comparisons >= criteria.minComparisons
    ? "forgotten"
    : "below_min_comparisons";
}
