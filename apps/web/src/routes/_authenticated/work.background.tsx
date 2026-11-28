import { createFileRoute } from "@tanstack/react-router";

import { RoutePending } from "~/entity/navigation/route-pending";
import { BackgroundWorkPage } from "~/features/activity/background-work-page";
import { pageTitle } from "~/lib/page-title";
import { RouteErrorComponent } from "~/ui/feedback/route-error";

export const Route = createFileRoute("/_authenticated/work/background")({
  component: BackgroundWorkPage,
  pendingComponent: RoutePending,
  errorComponent: RouteErrorComponent,
  head: () => ({ meta: [{ title: pageTitle("Background Work") }] }),
});
