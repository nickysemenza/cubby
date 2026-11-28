import { createFileRoute, redirect } from "@tanstack/react-router";

import { RoutePending } from "~/entity/navigation/route-pending";
import { WorkQueuePage } from "~/features/work-queue/work-queue-page";
import {
  hasWorkQueuePreset,
  workQueueHref,
  workQueueSearch,
} from "~/features/work-queue/work-queue-search";
import { pageTitle } from "~/lib/page-title";
import { RouteErrorComponent } from "~/ui/feedback/route-error";

export const Route = createFileRoute("/_authenticated/work/queue")({
  validateSearch: workQueueSearch,
  // The Agent and Research presets are Work tabs of their own.
  beforeLoad: ({ search, location }) => {
    if (hasWorkQueuePreset(search))
      throw redirect({ href: workQueueHref(search, location), replace: true });
  },
  component: WorkQueueRoute,
  pendingComponent: RoutePending,
  errorComponent: RouteErrorComponent,
  head: () => ({ meta: [{ title: pageTitle("Work queue") }] }),
});

function WorkQueueRoute() {
  return <WorkQueuePage search={Route.useSearch()} />;
}
