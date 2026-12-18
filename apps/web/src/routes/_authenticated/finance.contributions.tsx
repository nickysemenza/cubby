import { plainDate } from "@cubby/schemas/base-entity";
import { createFileRoute } from "@tanstack/react-router";
import { z } from "zod";

import { HouseholdContributionPage } from "#web/route-page/finance/ui/pages/contributions-page";
import { householdContribution } from "~/integrations/tanstack-query/generated/domains/householdContribution.gen";
import { pageTitle } from "~/lib/page-title";

const contributionsSearchSchema = z
  .object({
    since: plainDate.optional().catch(undefined),
    asOf: plainDate.optional().catch(undefined),
  })
  .transform(({ since, asOf }) => ({
    since: since && asOf && since > asOf ? undefined : since,
    asOf,
  }));

export const Route = createFileRoute("/_authenticated/finance/contributions")({
  validateSearch: contributionsSearchSchema,
  loaderDeps: ({ search }) => search,
  // Starts the scoped report; the ledger's read picks it up as it streams.
  loader: ({ context, deps }) => {
    void context.queryClient.prefetchQuery(
      householdContribution.ledger.queryOptions({
        ...(deps.since ? { since: deps.since } : {}),
        ...(deps.asOf ? { asOf: deps.asOf } : {}),
      }),
    );
  },
  component: HouseholdContributionPage,
  head: () => ({ meta: [{ title: pageTitle("Household Contribution") }] }),
});
