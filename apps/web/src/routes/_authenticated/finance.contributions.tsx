import { plainDate } from "@cubby/schemas/base-entity";
import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { z } from "zod";

import { HouseholdContributionLedger } from "#web/route-page/finance/ui/household-contribution-ledger";
import { Page } from "~/entity/page/page";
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

function HouseholdContributionPage() {
  const search = Route.useSearch();
  const navigate = useNavigate({ from: Route.fullPath });
  return (
    <Page variant="list" title="Household contribution" layout="full">
      <HouseholdContributionLedger
        since={search.since ?? null}
        asOf={search.asOf ?? null}
        onRangeChange={(next) =>
          void navigate({
            search: (prev) => ({
              since:
                next.since === undefined
                  ? prev.since
                  : (next.since ?? undefined),
              asOf:
                next.asOf === undefined ? prev.asOf : (next.asOf ?? undefined),
            }),
            replace: true,
          })
        }
      />
    </Page>
  );
}
