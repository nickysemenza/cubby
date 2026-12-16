import { createFileRoute } from "@tanstack/react-router";

import {
  FinanceTriagePage,
  prefetchFinanceTriage,
} from "~/domains/finance/ui/finance-triage";
import { pageTitle } from "~/lib/page-title";

export const Route = createFileRoute("/_authenticated/finance/triage")({
  // Starts the cluster and rule reads; the drain card reads on demand.
  loader: ({ context }) => {
    void prefetchFinanceTriage(context.queryClient);
  },
  component: FinanceTriagePage,
  head: () => ({ meta: [{ title: pageTitle("Finance triage") }] }),
});
