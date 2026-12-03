import {
  createFileRoute,
  stripSearchParams,
  useNavigate,
} from "@tanstack/react-router";

import { Page } from "~/entity/page/page";
import {
  cashFlowInputFromSearch,
  cashFlowSearchDefaults,
  cashFlowSearchSchema,
} from "~/features/finance/cash-flow-search";
import { CashFlowView } from "~/features/finance/cash-flow-view";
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

function CashFlowPage() {
  const search = Route.useSearch();
  const navigate = useNavigate({ from: Route.fullPath });
  return (
    <Page variant="list" title="Cash flow" layout="full">
      <CashFlowView
        search={search}
        onSearchChange={(next) =>
          void navigate({
            search: (prev) => ({ ...prev, ...next }),
            replace: true,
          })
        }
      />
    </Page>
  );
}
