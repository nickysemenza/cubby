import { createFileRoute } from "@tanstack/react-router";

import { RouteErrorComponent, RoutePending } from "#web/route-chrome";
import { PipelinesRoutePage } from "#web/route-page/system/ui/pages/pipelines-route-page";
import { workQueueSearch } from "~/domains/work-queue/ui/work-queue-search";
import { machinery } from "~/integrations/tanstack-query/generated/domains/machinery.gen";
import { workQueue } from "~/integrations/tanstack-query/generated/domains/workQueue.gen";
import { pageTitle } from "~/lib/page-title";

export const Route = createFileRoute("/_authenticated/system/pipelines")({
  validateSearch: workQueueSearch,
  loaderDeps: ({ search }) => ({ view: search.view }),
  loader: ({ context, deps }) => {
    if (!deps.view || deps.view === "overview") {
      void Promise.allSettled([
        context.queryClient.prefetchQuery(workQueue.status.queryOptions({})),
        context.queryClient.prefetchQuery(
          workQueue.diagnostics.queryOptions({}),
        ),
        context.queryClient.prefetchQuery(
          machinery.scheduledJobs.queryOptions({}),
        ),
      ]);
    }
    return { renderedAt: Date.now() };
  },
  component: PipelinesRoutePage,
  pendingComponent: RoutePending,
  errorComponent: RouteErrorComponent,
  head: () => ({ meta: [{ title: pageTitle("Pipelines") }] }),
});
