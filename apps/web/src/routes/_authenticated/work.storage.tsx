import { createFileRoute } from "@tanstack/react-router";

import { RoutePending } from "~/entity/navigation/route-pending";
import { StoragePage } from "~/features/activity/storage-page";
import { pageTitle } from "~/lib/page-title";
import { RouteErrorComponent } from "~/ui/feedback/route-error";

export const Route = createFileRoute("/_authenticated/work/storage")({
  component: StoragePage,
  pendingComponent: RoutePending,
  errorComponent: RouteErrorComponent,
  head: () => ({ meta: [{ title: pageTitle("Storage") }] }),
});
