import { createFileRoute } from "@tanstack/react-router";

import { StandingRulesPage } from "#web/route-page/work-queue/ui/pages/standing-rules-page";
import { workQueue } from "~/integrations/tanstack-query/generated/domains/workQueue.gen";
import { pageTitle } from "~/lib/page-title";

export const Route = createFileRoute("/_authenticated/work/standing-rules")({
  loader: ({ context }) => {
    void context.queryClient.prefetchQuery(
      workQueue.standingRules.queryOptions({}),
    );
  },
  head: () => ({ meta: [{ title: pageTitle("Standing rules") }] }),
  component: StandingRulesPage,
});
