import { createFileRoute } from "@tanstack/react-router";

import { Page } from "~/entity/page/page";
import { HouseholdInsights } from "~/features/finance/household-insights";
import { ingredientNetworkRead } from "~/features/recipe/ingredient-network";
import { recipe } from "~/integrations/tanstack-query/generated/domains/recipe.gen";
import { pageTitle } from "~/lib/page-title";

export const Route = createFileRoute("/_authenticated/finance/insights")({
  // Starts the recipe reads; each panel streams as its read lands.
  loader: ({ context }) => {
    void Promise.allSettled([
      context.queryClient.prefetchQuery(ingredientNetworkRead),
      context.queryClient.prefetchQuery(
        recipe.getIngredientUsage.queryOptions({}),
      ),
    ]);
  },
  component: InsightsPage,
  head: () => ({ meta: [{ title: pageTitle("Insights") }] }),
});

function InsightsPage() {
  return (
    <Page variant="list" title="Insights" layout="full">
      <HouseholdInsights />
    </Page>
  );
}
