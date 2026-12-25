import { createFileRoute } from "@tanstack/react-router";

import { RouteErrorComponent, RoutePending } from "#web/route-chrome";
import { HandledRoutePage } from "#web/route-page/activity/ui/pages/work-route-pages";
import { handledSearchSchema } from "~/domains/activity/ui/handled-search";
import { pageTitle } from "~/lib/page-title";

export const Route = createFileRoute("/_authenticated/work/handled")({
  // `record` (`<kind>:<CODE>`), `family`, `runId` and `sweep` scope pending
  // Suggestions; `status=automatic` and `auditFamily` show Cubby's changes.
  validateSearch: handledSearchSchema,
  component: HandledRoutePage,
  pendingComponent: RoutePending,
  errorComponent: RouteErrorComponent,
  head: () => ({ meta: [{ title: pageTitle("Changes") }] }),
});
