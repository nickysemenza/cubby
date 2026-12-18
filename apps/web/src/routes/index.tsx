import { createFileRoute, redirect } from "@tanstack/react-router";

import { getHomeAsOfWindow } from "~/domains/home/ui/home-as-of-window";
import { householdPulseQueryOptions } from "~/domains/home/ui/household-pulse";
import { TodayPage } from "~/domains/home/ui/today-page";
import { installFeatures } from "~/domains/registry";
import { cursorQueryOptions } from "~/integrations/tanstack-query/cursor-query-options";
import { entityReport } from "~/integrations/tanstack-query/generated/domains/entityReport.gen";
import { expense } from "~/integrations/tanstack-query/generated/domains/expense.gen";
import { location } from "~/integrations/tanstack-query/generated/domains/location.gen";
import { machinery } from "~/integrations/tanstack-query/generated/domains/machinery.gen";
import { meal } from "~/integrations/tanstack-query/generated/domains/meal.gen";

export const Route = createFileRoute("/")({
  // The home dashboard is authenticated-only (the counts/feeds are all
  // per-user). Guard it like `_authenticated` so a logged-out load redirects
  // to sign-in instead of rendering a dashboard of zeros. Reuses the root's
  // server-side session read via context.
  beforeLoad: ({ context }) => {
    if (!context.isAuthed) {
      // oxlint-disable-next-line typescript/only-throw-error -- TanStack Router redirect/notFound control flow
      throw redirect({
        to: "/auth/$authView",
        params: { authView: "sign-in" },
      });
    }
  },
  loader: ({ context }) => {
    const asOf = getHomeAsOfWindow();
    const dashboard = Promise.allSettled([
      context.queryClient.prefetchQuery(householdPulseQueryOptions()),
      context.queryClient.prefetchQuery(
        machinery.needsYou.queryOptions({ summary: true }),
      ),
      context.queryClient.prefetchInfiniteQuery(
        cursorQueryOptions(entityReport.get, {
          slot: "task.briefing",
          scope: { kind: "list", entity: "task", filters: {} },
        }),
      ),
      context.queryClient.prefetchQuery(
        meal.upcomingSummary.queryOptions(asOf.meals),
      ),
      context.queryClient.prefetchQuery(
        location.valuationSummary.queryOptions(),
      ),
      context.queryClient.prefetchQuery(
        expense.monthlySummary.queryOptions(asOf.spend.filters),
      ),
    ]);
    // Keep server reads inside the request database scope. Client navigation can stream.
    if (import.meta.env.SSR) return dashboard.then(() => ({ asOf }));
    return { asOf };
  },
  component: Home,
});

function Home() {
  // Home sits outside `_authenticated`, which otherwise installs the feature
  // registry its pickers read; idempotent.
  installFeatures();
  const { asOf } = Route.useLoaderData();
  return <TodayPage asOf={asOf} />;
}
