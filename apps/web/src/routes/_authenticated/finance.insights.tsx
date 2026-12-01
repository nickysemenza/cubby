import { createFileRoute } from "@tanstack/react-router";

import { Page } from "~/entity/page/page";
import { HouseholdInsights } from "~/features/finance/household-insights";
import { pageTitle } from "~/lib/page-title";

export const Route = createFileRoute("/_authenticated/finance/insights")({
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
