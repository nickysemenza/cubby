import { standingRuleDomainSchema } from "@cubby/schemas/standing-rule";
import { createFileRoute } from "@tanstack/react-router";
import { z } from "zod";

import { StandingRulesPage } from "#web/route-page/work-queue/ui/pages/standing-rules-page";
import { standingRules } from "~/integrations/tanstack-query/generated/domains/standingRules.gen";
import { workQueue } from "~/integrations/tanstack-query/generated/domains/workQueue.gen";
import { pageTitle } from "~/lib/page-title";

export const Route = createFileRoute("/_authenticated/work/standing-rules")({
  validateSearch: z.object({
    domain: standingRuleDomainSchema.optional().catch(undefined),
  }),
  loaderDeps: ({ search }) => ({ domain: search.domain }),
  loader: ({ context, deps }) => {
    void Promise.allSettled([
      context.queryClient.prefetchQuery(
        standingRules.list.queryOptions(
          deps.domain ? { domain: deps.domain } : {},
        ),
      ),
      context.queryClient.prefetchQuery(
        workQueue.standingRules.queryOptions({}),
      ),
    ]);
  },
  head: () => ({ meta: [{ title: pageTitle("Standing rules") }] }),
  component: StandingRulesPage,
});
