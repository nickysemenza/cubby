import { createFileRoute } from "@tanstack/react-router";

import { financeAnomaliesQueryOptions } from "~/domains/finance/ui/finance-anomalies";
import { spendingSearchSchema } from "~/domains/finance/ui/spending-search";
import { SpendingWorkbench } from "~/domains/finance/ui/spending-workbench";
import { Page } from "~/entity/page/page";
import { pageTitle } from "~/lib/page-title";

export const Route = createFileRoute("/_authenticated/finance/spending")({
  validateSearch: (raw) => spendingSearchSchema.parse(raw),
  loader: ({ context }) => {
    void context.queryClient.prefetchQuery(financeAnomaliesQueryOptions());
  },
  component: SpendingPage,
  head: () => ({ meta: [{ title: pageTitle("Spending") }] }),
});

function SpendingPage() {
  const search = Route.useSearch();
  const navigate = Route.useNavigate();

  return (
    <Page variant="list" deferredBody title="Spending" layout="full">
      <div className="mx-auto w-full max-w-6xl px-4 py-4 md:px-6">
        <SpendingWorkbench
          search={search}
          onSearchChange={(next) =>
            void navigate({
              search: next,
              replace: true,
            })
          }
        />
      </div>
    </Page>
  );
}
