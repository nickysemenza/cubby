import { createFileRoute } from "@tanstack/react-router";

import { FinanceTriagePage } from "#web/route-page/finance/ui/finance-triage";
import { standingRules } from "~/integrations/tanstack-query/generated/domains/standingRules.gen";
import { pageTitle } from "~/lib/page-title";

export const Route = createFileRoute("/_authenticated/finance/triage")({
  // Starts the held-statement cluster preview; the drain card reads on demand.
  loader: ({ context }) => {
    void context.queryClient.prefetchQuery(
      standingRules.previewClusters.queryOptions({ limit: 10 }),
    );
  },
  component: FinanceTriagePage,
  head: () => ({ meta: [{ title: pageTitle("Finance triage") }] }),
});
