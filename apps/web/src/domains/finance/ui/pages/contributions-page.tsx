import { getRouteApi, useNavigate } from "@tanstack/react-router";

import { HouseholdContributionLedger } from "~/domains/finance/ui/household-contribution-ledger";
import { Page } from "~/entity/page/page";

const route = getRouteApi("/_authenticated/finance/contributions");

export function HouseholdContributionPage() {
  const search = route.useSearch();
  const navigate = useNavigate({ from: "/finance/contributions" });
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
