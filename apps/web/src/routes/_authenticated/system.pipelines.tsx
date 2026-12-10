import { createFileRoute } from "@tanstack/react-router";

import { RoutePending } from "~/entity/navigation/route-pending";
import { PipelinesPage } from "~/features/system/pipelines-page";
import { scheduledJobsQueryOptions } from "~/features/system/scheduled-jobs";
import { prefetchStuckWork } from "~/features/system/stuck-work";
import { workQueueSearch } from "~/features/work-queue/work-queue-search";
import { pageTitle } from "~/lib/page-title";
import { RouteErrorComponent } from "~/ui/primitives/route-error";

export const Route = createFileRoute("/_authenticated/system/pipelines")({
  validateSearch: workQueueSearch,
  loaderDeps: ({ search }) => ({ view: search.view }),
  loader: ({ context, deps }) => {
    if (!deps.view || deps.view === "overview") {
      void prefetchStuckWork(context.queryClient);
      void context.queryClient.prefetchQuery(scheduledJobsQueryOptions());
    }
    return { renderedAt: Date.now() };
  },
  component: PipelinesRoute,
  pendingComponent: RoutePending,
  errorComponent: RouteErrorComponent,
  head: () => ({ meta: [{ title: pageTitle("Pipelines") }] }),
});

function PipelinesRoute() {
  const search = Route.useSearch();
  const { renderedAt } = Route.useLoaderData();
  const navigate = Route.useNavigate();
  return (
    <PipelinesPage
      search={search}
      renderedAt={renderedAt}
      onViewChange={(view) =>
        void navigate({
          // Each view owns its own filters; switching starts clean.
          search: view === "overview" ? {} : { view },
        })
      }
    />
  );
}
