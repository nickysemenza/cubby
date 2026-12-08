import { createFileRoute, stripSearchParams } from "@tanstack/react-router";

import { entityMetadataQueryOptions } from "~/entity/metadata";
import {
  mealSuggestionsSearchDefaults,
  mealSuggestionsSearchSchema,
} from "~/features/meal/meal-search";
import { MealsSuggestionsRoutePage } from "~/features/meal/pages/suggestions-page";
import { makeableQueryOptions } from "~/features/meal/suggestions-page";
import { pageTitle } from "~/lib/page-title";

export const Route = createFileRoute("/_authenticated/meals/suggestions")({
  validateSearch: mealSuggestionsSearchSchema,
  search: { middlewares: [stripSearchParams(mealSuggestionsSearchDefaults)] },
  loaderDeps: ({ search }) => ({ filter: search.filter }),
  // Each card's Add to meal reads the meal metadata, so it starts beside the
  // recipes instead of after them.
  loader: ({ context, deps }) => {
    void Promise.allSettled([
      context.queryClient.prefetchQuery(
        makeableQueryOptions(deps.filter ?? "all"),
      ),
      context.queryClient.prefetchQuery(entityMetadataQueryOptions("meal")),
    ]);
  },
  component: MealsSuggestionsRoutePage,
  head: () => ({ meta: [{ title: pageTitle("What can I make?") }] }),
});
