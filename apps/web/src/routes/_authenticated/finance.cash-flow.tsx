import { createFileRoute, stripSearchParams } from "@tanstack/react-router";

import { CashFlowPage } from "#web/route-page/finance/ui/pages/cash-flow-page";
import {
  cashFlowInputFromSearch,
  cashFlowSearchDefaults,
  cashFlowSearchSchema,
} from "~/domains/finance/ui/cash-flow-search";
import { cashFlow } from "~/integrations/tanstack-query/generated/domains/cashFlow.gen";
import { pageTitle } from "~/lib/page-title";

export const Route = createFileRoute("/_authenticated/finance/cash-flow")({
  validateSearch: cashFlowSearchSchema,
  search: { middlewares: [stripSearchParams(cashFlowSearchDefaults)] },
  loaderDeps: ({ search }) => search,
  // Starts the projection the view reads; it streams with the page.
  loader: ({ context, deps }) => {
    void context.queryClient.prefetchQuery(
      cashFlow.projection.queryOptions(cashFlowInputFromSearch(deps)),
    );
  },
  head: () => ({ meta: [{ title: pageTitle("Cash flow") }] }),
  component: CashFlowPage,
});
