import { createFileRoute } from "@tanstack/react-router";

import { SpendingPage } from "#web/route-page/finance/ui/pages/spending-page";
import { spendingSearchSchema } from "~/domains/finance/ui/spending-search";
import { observability } from "~/integrations/tanstack-query/generated/domains/observability.gen";
import { pageTitle } from "~/lib/page-title";

export const Route = createFileRoute("/_authenticated/finance/spending")({
  validateSearch: (raw) => spendingSearchSchema.parse(raw),
  loader: ({ context }) => {
    void context.queryClient.prefetchQuery(
      observability.financeAnomalies.queryOptions({}),
    );
  },
  component: SpendingPage,
  head: () => ({ meta: [{ title: pageTitle("Spending") }] }),
});
