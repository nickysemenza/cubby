import { createFileRoute } from "@tanstack/react-router";

import { CategorySpend } from "~/domains/finance/ui/category-spend";
import {
  FinanceAnomalies,
  financeAnomaliesQueryOptions,
} from "~/domains/finance/ui/finance-anomalies";
import { Page } from "~/entity/page/page";
import { pageTitle } from "~/lib/page-title";
import { Stack } from "~/ui/surfaces/stack";

export const Route = createFileRoute("/_authenticated/finance/insights")({
  // Starts the anomaly read; the category chart reads after hydration.
  loader: ({ context }) => {
    void context.queryClient.prefetchQuery(financeAnomaliesQueryOptions());
  },
  component: InsightsPage,
  head: () => ({ meta: [{ title: pageTitle("Insights") }] }),
});

/** Money only: what looks off in the ledger, then where recent spend went. */
function InsightsPage() {
  return (
    <Page variant="list" deferredBody title="Insights" layout="full">
      <Stack gap="lg" className="mx-auto w-full max-w-5xl px-4 py-4 md:px-6">
        <FinanceAnomalies />
        <CategorySpend />
      </Stack>
    </Page>
  );
}
