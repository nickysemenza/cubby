import { createFileRoute, useNavigate, redirect } from "@tanstack/react-router";

import { RoutePending } from "~/entity/navigation/route-pending";
import { SuggestionsPage } from "~/entity/suggestions/queue/suggestions-page";
import { suggestionsSearchSchema } from "~/entity/suggestions/queue/suggestions-search";
import { todaySearchFromSuggestions } from "~/features/home/today-search";
import { pageTitle } from "~/lib/page-title";
import { RouteErrorComponent } from "~/ui/feedback/route-error";

export const Route = createFileRoute("/_authenticated/work/suggestions")({
  // The page is the "Changes by Cubby" history; `record` (`<kind>:<CODE>`)
  // and `auditFamily` scope it.
  validateSearch: suggestionsSearchSchema,
  beforeLoad: ({ search, location }) => {
    if (search.status === "applied_automatically")
      throw redirect({
        to: "/work/suggestions",
        search: { ...search, status: "automatic" },
        hash: location.hash || undefined,
        replace: true,
      });
    // Pending review is Today's Needs you: a link carrying a review scope
    // moves there with it. The bare page is the "Changes by Cubby" history.
    if (
      search.status !== "automatic" &&
      search.auditFamily === undefined &&
      (search.family ?? search.record ?? search.runId ?? search.sweep) !==
        undefined
    )
      throw redirect({
        to: "/",
        search: todaySearchFromSuggestions(search),
        replace: true,
      });
  },
  component: SuggestionsRoute,
  pendingComponent: RoutePending,
  errorComponent: RouteErrorComponent,
  head: () => ({ meta: [{ title: pageTitle("Changes by Cubby") }] }),
});

function SuggestionsRoute() {
  const search = Route.useSearch();
  const navigate = useNavigate();
  return (
    <SuggestionsPage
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
