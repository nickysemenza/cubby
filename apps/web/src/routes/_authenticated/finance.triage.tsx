import { createFileRoute } from "@tanstack/react-router";

import { FinanceTriagePage } from "#web/route-page/finance/ui/finance-triage";
import { machinery } from "~/integrations/tanstack-query/generated/domains/machinery.gen";
import { standingRules } from "~/integrations/tanstack-query/generated/domains/standingRules.gen";
import { pageTitle } from "~/lib/page-title";

export const Route = createFileRoute("/_authenticated/finance/triage")({
  // Starts the cluster and rule reads; the drain card reads on demand.
  loader: ({ context }) => {
    void Promise.allSettled([
      context.queryClient.prefetchQuery(
        machinery.needsYou.queryOptions({ limit: 100 }),
      ),
      context.queryClient.prefetchQuery(
        standingRules.list.queryOptions({ domain: "finance" }),
      ),
    ]);
  },
  component: FinanceTriagePage,
  head: () => ({ meta: [{ title: pageTitle("Finance triage") }] }),
});
