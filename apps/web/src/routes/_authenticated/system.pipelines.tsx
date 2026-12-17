import { createFileRoute } from "@tanstack/react-router";

import { PipelinesPage } from "~/domains/system/ui/pipelines-page";
import { scheduledJobsQueryOptions } from "~/domains/system/ui/scheduled-jobs";
import { prefetchStuckWork } from "~/domains/system/ui/stuck-work";
import { workQueueSearch } from "~/domains/work-queue/ui/work-queue-search";
import { RoutePending } from "~/entity/navigation/route-pending";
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
      onFocusChange={(focus) =>
        void navigate({
          replace: true,
          search: (previous) => ({
            ...previous,
            focus: focus ?? undefined,
          }),
        })
      }
    />
  );
}
