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
  reconciliation: [
    "purchase",
    "vendor",
    "email",
    "shopOrder",
    "financialTransaction",
    "run",
  ] as const,
  providers: [] as const,
  retailers: [
    "vendorAccount",
    "purchase",
    "financialTransaction",
    "run",
  ] as const,
  jobs: ["run"] as const,
  map: [] as const,
};

export const Route = createFileRoute("/_authenticated/system/background")({
  validateSearch: backgroundSearchSchema,
  // Entity pills and lists read this metadata synchronously and throw without it.
  beforeLoad: async ({ context, search }) => {
    await Promise.all(
      VIEW_ENTITIES[resolveBackgroundView(search)].map((entity) =>
        ensureEntityMetadata(context.queryClient, entity),
      ),
    );
  },
  loaderDeps: ({ search }) => ({ view: resolveBackgroundView(search) }),
  loader: ({ context, deps }) => {
    // Return the shell immediately on SSR instead of blocking HTML on the
    // full overview or leaving unawaited DB prefetches past the request scope.
    if (import.meta.env.SSR) return undefined;
    if (deps.view === "overview") {
      void context.queryClient.prefetchQuery(
        observability.backgroundOverview.queryOptions({
          accountLimit: BACKGROUND_ACCOUNT_LIMIT_MAX,
        }),
      );
    } else if (deps.view === "mail") {
      void context.queryClient.prefetchQuery(
        purchaseImport.mailCoverage.queryOptions({}),
      );
    } else if (deps.view === "reconciliation" || deps.view === "providers") {
      void context.queryClient.prefetchQuery(
        observability.sourcesOverview.queryOptions({}),
      );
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
