import { createFileRoute, stripSearchParams } from "@tanstack/react-router";

import { RankingsPage } from "#web/route-page/ranking/ui/rankings-page";
import {
  rankingsSearchDefaults,
  rankingsSearchSchema,
} from "~/domains/ranking/ui/rankings-search";
import { ranking } from "~/integrations/tanstack-query/generated/domains/ranking.gen";
import { pageTitle } from "~/lib/page-title";

export const Route = createFileRoute("/_authenticated/rankings")({
  validateSearch: rankingsSearchSchema,
  search: { middlewares: [stripSearchParams(rankingsSearchDefaults)] },
  loaderDeps: ({ search }) => search,
  // The signed-in member's view starts its matchup and board with the page;
  // consensus and other members' boards read on demand.
  loader: ({ context, deps }) => {
    if (deps.scope === "products") {
      void context.queryClient.prefetchQuery(
        ranking.scopes.queryOptions(
          deps.category ? { categoryId: deps.category } : {},
        ),
      );
      return;
    }
    if (deps.view === "consensus" || deps.member) return;
    const scope = deps.scope ?? "outing_sets:shows";
    void Promise.allSettled([
      context.queryClient.prefetchQuery(
        ranking.nextMatch.queryOptions({ scope }),
      ),
      context.queryClient.prefetchQuery(
        ranking.leaderboard.queryOptions({
          scope,
          includeRecency: scope === "outing_sets:shows",
        }),
      ),
    ]);
  },
  component: RankingsPage,
  head: () => ({ meta: [{ title: pageTitle("Rankings") }] }),
});
