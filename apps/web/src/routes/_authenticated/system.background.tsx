import { BACKGROUND_ACCOUNT_LIMIT_MAX } from "@cubby/schemas/background-overview";
import { createFileRoute } from "@tanstack/react-router";

import { RouteErrorComponent, RoutePending } from "#web/route-chrome";
import { BackgroundWorkRoutePage } from "#web/route-page/system/ui/pages/background-work-page";
import {
  backgroundSearchSchema,
  resolveBackgroundView,
} from "~/domains/system/ui/background/background-search";
import { ensureEntityMetadata } from "~/entity/metadata";
import { machinery } from "~/integrations/tanstack-query/generated/domains/machinery.gen";
import { observability } from "~/integrations/tanstack-query/generated/domains/observability.gen";
import { purchaseImport } from "~/integrations/tanstack-query/generated/domains/purchaseImport.gen";
import { pageTitle } from "~/lib/page-title";

const VIEW_ENTITIES = {
  overview: ["run", "vendorAccount", "vendor", "ledgerParty"] as const,
  queue: ["run"] as const,
  mail: ["email", "vendor", "vendorAccount", "purchase", "run"] as const,
  reconciliation: ["purchase", "vendor", "email", "shopOrder"] as const,
  providers: [] as const,
  jobs: ["run"] as const,
  map: [] as const,
};

export const Route = createFileRoute("/_authenticated/system/background")({
  validateSearch: backgroundSearchSchema,
  beforeLoad: async ({ context, search }) => {
    const entities = VIEW_ENTITIES[resolveBackgroundView(search)];
    if (entities.length > 0) {
      await Promise.all(
        entities.map((entity) =>
          ensureEntityMetadata(context.queryClient, entity),
        ),
      );
    }
  },
  loaderDeps: ({ search }) => ({ view: resolveBackgroundView(search) }),
  loader: ({ context, deps }) => {
    if (deps.view === "overview") {
      const overview = context.queryClient.prefetchQuery(
        observability.backgroundOverview.queryOptions({
          accountLimit: BACKGROUND_ACCOUNT_LIMIT_MAX,
        }),
      );
      if (import.meta.env.SSR) return overview;
    } else if (deps.view === "mail") {
      void context.queryClient.prefetchQuery(
        purchaseImport.mailCoverage.queryOptions({}),
      );
    } else if (deps.view === "reconciliation" || deps.view === "providers") {
      const sources = context.queryClient.prefetchQuery(
        observability.sourcesOverview.queryOptions({}),
      );
      if (import.meta.env.SSR) return sources;
    } else if (deps.view === "jobs") {
      void context.queryClient.prefetchQuery(
        machinery.scheduledJobs.queryOptions({}),
      );
    }
    return undefined;
  },
  component: BackgroundWorkRoutePage,
  pendingComponent: RoutePending,
  errorComponent: RouteErrorComponent,
  head: () => ({ meta: [{ title: pageTitle("Background work") }] }),
});
