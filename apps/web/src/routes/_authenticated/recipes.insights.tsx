import { createFileRoute } from "@tanstack/react-router";

import { RecipeInsights } from "#web/route-page/recipe/ui/recipe-insights";
import { ingredientNetworkRead } from "~/domains/recipe/ui/ingredient-network";
import { Page } from "~/entity/page/page";
import { recipe } from "~/integrations/tanstack-query/generated/domains/recipe.gen";
import { pageTitle } from "~/lib/page-title";

export const Route = createFileRoute("/_authenticated/recipes/insights")({
  // Starts both recipe reads; each panel streams as its read lands.
  loader: ({ context }) => {
    void Promise.allSettled([
      context.queryClient.prefetchQuery(ingredientNetworkRead),
      context.queryClient.prefetchQuery(
        recipe.getIngredientUsage.queryOptions({}),
      ),
    ]);
  },
  component: RecipeInsightsPage,
  head: () => ({ meta: [{ title: pageTitle("Recipe insights") }] }),
});

function RecipeInsightsPage() {
  return (
    <Page variant="list" title="Recipe insights" layout="full">
      <RecipeInsights />
    </Page>
  );
}
