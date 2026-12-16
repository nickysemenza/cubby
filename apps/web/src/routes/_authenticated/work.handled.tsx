import { createFileRoute, useNavigate } from "@tanstack/react-router";

import { HandledPage } from "~/domains/activity/ui/handled-page";
import { handledSearchSchema } from "~/domains/activity/ui/handled-search";
import { RoutePending } from "~/entity/navigation/route-pending";
import { pageTitle } from "~/lib/page-title";
import { RouteErrorComponent } from "~/ui/primitives/route-error";

export const Route = createFileRoute("/_authenticated/work/handled")({
  // `record` (`<kind>:<CODE>`), `family`, `runId` and `sweep` scope pending
  // Suggestions; `status=automatic` and `auditFamily` show Cubby's changes.
  validateSearch: handledSearchSchema,
  component: HandledRoute,
  pendingComponent: RoutePending,
  errorComponent: RouteErrorComponent,
  head: () => ({ meta: [{ title: pageTitle("Handled") }] }),
});

function HandledRoute() {
  const search = Route.useSearch();
  const navigate = useNavigate();
  return (
    <HandledPage
      search={search}
      onSearch={(patch, replace = false) =>
        void navigate({
          to: ".",
          replace,
          search: (previous) => ({ ...previous, ...patch }),
        })
      }
    />
  );
}
