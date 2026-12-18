import { createFileRoute } from "@tanstack/react-router";

import { RecipeInsightsPage } from "#web/route-page/recipe/ui/recipe-insights";
import { recipe } from "~/integrations/tanstack-query/generated/domains/recipe.gen";
import { pageTitle } from "~/lib/page-title";

export const Route = createFileRoute("/_authenticated/recipes/insights")({
  // Starts both recipe reads; each panel streams as its read lands.
  loader: ({ context }) => {
    void Promise.allSettled([
      context.queryClient.prefetchQuery(
        recipe.getIngredientCooccurrence.queryOptions({ minEdgeWeight: 2 }),
      ),
      context.queryClient.prefetchQuery(
        recipe.getIngredientUsage.queryOptions({}),
      ),
    ]);
  },
  component: RecipeInsightsPage,
  head: () => ({ meta: [{ title: pageTitle("Recipe insights") }] }),
});
