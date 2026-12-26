import { createFileRoute } from "@tanstack/react-router";

import { SourcesPage } from "#web/route-page/system/ui/pages/sources-page";
import {
  resolveSourcesView,
  sourcesSearchSchema,
} from "~/domains/system/ui/sources/sources-search";
import { ensureEntityMetadata } from "~/entity/metadata";
import { observability } from "~/integrations/tanstack-query/generated/domains/observability.gen";
import { purchaseImport } from "~/integrations/tanstack-query/generated/domains/purchaseImport.gen";
import { workQueue } from "~/integrations/tanstack-query/generated/domains/workQueue.gen";
import { pageTitle } from "~/lib/page-title";

const VIEW_ENTITIES = {
  overview: ["vendor", "run", "shopOrder", "ledgerParty"] as const,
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
    const overview = context.queryClient.prefetchQuery(
      observability.sourcesOverview.queryOptions({}),
    );
    if (deps.view === "overview") {
      void context.queryClient.prefetchQuery(
        workQueue.diagnostics.queryOptions({}),
      );
    }
    if (deps.view === "mail") {
      void context.queryClient.prefetchQuery(
        purchaseImport.mailCoverage.queryOptions({}),
      );
    }
    // Keep the request database alive for the retained snapshot read on SSR.
    if (import.meta.env.SSR) return overview;
  },
  head: () => ({ meta: [{ title: pageTitle("Sources") }] }),
  component: SourcesPage,
});
