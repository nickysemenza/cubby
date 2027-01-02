import { createFileRoute, redirect } from "@tanstack/react-router";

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
};

export const Route = createFileRoute("/_authenticated/system/background")({
  validateSearch: backgroundSearchSchema,
  // Entity pills and lists read this metadata synchronously and throw without it.
  beforeLoad: async ({ context, search }) => {
    const view = resolveBackgroundView(search);
    if (!view) {
      // oxlint-disable-next-line typescript/only-throw-error -- TanStack Router redirect/notFound control flow
      throw redirect({ to: "/work", replace: true });
    }
    await Promise.all(
      VIEW_ENTITIES[view].map((entity) =>
        ensureEntityMetadata(context.queryClient, entity),
      ),
    );
  },
  loaderDeps: ({ search }) => ({ view: resolveBackgroundView(search) }),
  loader: ({ context, deps }) => {
    // Return the shell immediately on SSR instead of blocking HTML on
    // unawaited DB prefetches past the request scope.
    if (import.meta.env.SSR || !deps.view) return undefined;
    if (deps.view === "mail") {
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
