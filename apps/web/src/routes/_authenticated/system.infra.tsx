import { createFileRoute } from "@tanstack/react-router";

import { InfraPage } from "#web/route-page/system/ui/pages/infra-page";
import {
  AI_USAGE_DEFAULT_DAYS,
  infraSearchSchema,
} from "~/domains/system/ui/infra-search";
import { ai } from "~/integrations/tanstack-query/generated/domains/ai.gen";
import { aiFunding } from "~/integrations/tanstack-query/generated/domains/aiFunding.gen";
import { webFetch } from "~/integrations/tanstack-query/generated/domains/webFetch.gen";
import { pageTitle } from "~/lib/page-title";

export const Route = createFileRoute("/_authenticated/system/infra")({
  validateSearch: infraSearchSchema,
  loaderDeps: ({ search }) => ({ view: search.view }),
  // Starts the open view's first read; the Usage view's recent calls stay a
  // browser read because their search and filters keep previous rows.
  loader: ({ context, deps }) => {
    const { queryClient } = context;
    switch (deps.view ?? "execution") {
      case "execution":
        void queryClient.prefetchQuery(
          ai.executionMetrics.queryOptions(undefined),
        );
        return;
      case "database":
        void queryClient.prefetchQuery(ai.dbMetrics.queryOptions(undefined));
        return;
      case "models":
      case "usage":
        void queryClient.prefetchQuery(
          ai.usageSummary.queryOptions({ days: AI_USAGE_DEFAULT_DAYS }),
        );
        if (deps.view === "models") {
          void queryClient.prefetchQuery(ai.modelPricing.queryOptions({}));
          void queryClient.prefetchQuery(
            ai.runUsageBenchmarks.queryOptions({ days: AI_USAGE_DEFAULT_DAYS }),
          );
        } else {
          void queryClient.prefetchQuery(aiFunding.status.queryOptions({}));
        }
        return;
      case "decisions":
        void queryClient.prefetchQuery(
          ai.decisionCatalog.queryOptions(undefined),
        );
        return;
      case "fetches":
        void queryClient.prefetchQuery(webFetch.summary.queryOptions({}));
        return;
    }
  },
  component: InfraPage,
  head: () => ({ meta: [{ title: pageTitle("Infra") }] }),
});
