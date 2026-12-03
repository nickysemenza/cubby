import { createFileRoute, redirect } from "@tanstack/react-router";

import { RoutePending } from "~/entity/navigation/route-pending";
import { WorkQueuePage } from "~/features/work-queue/work-queue-page";
import { workQueueSearch } from "~/features/work-queue/work-queue-search";
import { pageTitle } from "~/lib/page-title";
import { RouteErrorComponent } from "~/ui/feedback/route-error";

export const Route = createFileRoute("/_authenticated/work/queue")({
  validateSearch: workQueueSearch,
  beforeLoad: ({ search }) => {
    // Work Overview owns the member's review rows.
    if (search.view === "human") throw redirect({ to: "/work", replace: true });
  },
  component: WorkQueueRoute,
  pendingComponent: RoutePending,
  errorComponent: RouteErrorComponent,
  head: () => ({ meta: [{ title: pageTitle("Work queue") }] }),
});

function WorkQueueRoute() {
  return <WorkQueuePage search={Route.useSearch()} />;
}
