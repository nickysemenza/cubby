import { createFileRoute } from "@tanstack/react-router";

import { Page } from "~/entity/page/page";
import {
  FinanceAnomalies,
  financeAnomaliesQueryOptions,
} from "~/features/finance/finance-anomalies";
import { HouseholdInsights } from "~/features/finance/household-insights";
import { ingredientNetworkRead } from "~/features/recipe/ingredient-network";
import { recipe } from "~/integrations/tanstack-query/generated/domains/recipe.gen";
import { pageTitle } from "~/lib/page-title";
import { Stack } from "~/ui/surfaces/stack";

export const Route = createFileRoute("/_authenticated/finance/insights")({
  // Starts the anomaly and recipe reads; each panel streams as its read lands.
  loader: ({ context }) => {
    void Promise.allSettled([
      context.queryClient.prefetchQuery(financeAnomaliesQueryOptions()),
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
      <Stack gap="lg">
        <FinanceAnomalies />
        <HouseholdInsights />
      </Stack>
    </Page>
  );
}
