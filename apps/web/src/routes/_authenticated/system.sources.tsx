import { createFileRoute } from "@tanstack/react-router";

import { ensureEntityMetadata } from "~/entity/metadata";
import { SourcesPage } from "~/features/system/pages/sources-page";
import { sourcesOverviewQueryOptions } from "~/features/system/sources/sources-observability";
import {
  resolveSourcesView,
  sourcesSearchSchema,
} from "~/features/system/sources/sources-search";
import { purchaseImport } from "~/integrations/tanstack-query/generated/domains/purchaseImport.gen";
import { pageTitle } from "~/lib/page-title";

const VIEW_ENTITIES = {
  overview: ["vendor", "run", "shopOrder"] as const,
  mail: ["email", "vendor", "vendorAccount", "purchase", "run"] as const,
  reconciliation: ["purchase", "vendor", "email", "shopOrder"] as const,
  history: [] as const,
};

export const Route = createFileRoute("/_authenticated/system/sources")({
  validateSearch: sourcesSearchSchema,
  beforeLoad: async ({ context, search }) => {
    const entities = VIEW_ENTITIES[resolveSourcesView(search)];
    if (entities.length > 0) {
      await Promise.all(
        entities.map((entity) =>
          ensureEntityMetadata(context.queryClient, entity),
        ),
      );
    }
  },
  loaderDeps: ({ search }) => ({ view: resolveSourcesView(search) }),
  loader: ({ context, deps }) => {
    void context.queryClient.prefetchQuery(sourcesOverviewQueryOptions());
    if (deps.view === "mail") {
      void context.queryClient.prefetchQuery(
        purchaseImport.mailCoverage.queryOptions({}),
      );
    }
  },
  head: () => ({ meta: [{ title: pageTitle("Sources") }] }),
  component: SourcesPage,
});
