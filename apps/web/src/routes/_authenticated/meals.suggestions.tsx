import { createFileRoute, stripSearchParams } from "@tanstack/react-router";

import { MealsSuggestionsRoutePage } from "#web/route-page/meal/ui/pages/suggestions-page";
import {
  mealSuggestionsSearchDefaults,
  mealSuggestionsSearchSchema,
} from "~/domains/meal/ui/meal-search";
import { entityMetadataQueryOptions } from "~/entity/metadata";
import { recipeAvailability } from "~/integrations/tanstack-query/generated/domains/recipeAvailability.gen";
import { pageTitle } from "~/lib/page-title";

export const Route = createFileRoute("/_authenticated/meals/suggestions")({
  validateSearch: mealSuggestionsSearchSchema,
  search: { middlewares: [stripSearchParams(mealSuggestionsSearchDefaults)] },
  // Every readiness filter narrows one ranked read, so the filter is not a
  // loader dependency. Each card's Add to meal reads the meal metadata, so it
  // starts beside the recipes instead of after them.
  loader: ({ context }) => {
    void Promise.allSettled([
      context.queryClient.prefetchQuery(
        recipeAvailability.getMakeable.queryOptions({}),
      ),
      context.queryClient.prefetchQuery(entityMetadataQueryOptions("meal")),
    ]);
  },
  component: MealsSuggestionsRoutePage,
  head: () => ({ meta: [{ title: pageTitle("What can I make?") }] }),
});
