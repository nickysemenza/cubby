import { createFileRoute } from "@tanstack/react-router";

import { HouseholdContributionLedger } from "~/domains/finance/ui/household-contribution-ledger";
import { Page } from "~/entity/page/page";
import { householdContribution } from "~/integrations/tanstack-query/generated/domains/householdContribution.gen";
import { pageTitle } from "~/lib/page-title";

export const Route = createFileRoute("/_authenticated/finance/contributions")({
  // Starts today's report; the ledger's read picks it up as it streams.
  loader: ({ context }) => {
    void context.queryClient.prefetchQuery(
      householdContribution.ledger.queryOptions({}),
    );
  },
  component: HouseholdContributionPage,
  head: () => ({ meta: [{ title: pageTitle("Household Contribution") }] }),
});

function HouseholdContributionPage() {
  return (
    <Page variant="list" title="Household contribution" layout="full">
      <HouseholdContributionLedger />
    </Page>
  );
}
