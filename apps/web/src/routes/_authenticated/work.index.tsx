import { runShortcode } from "@cubby/schemas/identifiers";
import { needsYouDomainSchema } from "@cubby/schemas/needs-you";
import { parseShortcode } from "@cubby/schemas/values/shortcode";
import { createFileRoute } from "@tanstack/react-router";
import { z } from "zod";

import { WorkRoutePage } from "#web/route-page/activity/ui/pages/work-route-pages";
import { isLikelyDuplicatesCluster } from "~/entity/machinery/likely-duplicates-model";
import { duplicates } from "~/integrations/tanstack-query/generated/domains/duplicates.gen";
import { machinery } from "~/integrations/tanstack-query/generated/domains/machinery.gen";
import { workQueue } from "~/integrations/tanstack-query/generated/domains/workQueue.gen";
import { pageTitle } from "~/lib/page-title";

const GROUPS_PER_PAGE = 50;

export const Route = createFileRoute("/_authenticated/work/")({
  validateSearch: z.object({
    piRecord: z
      .string()
      .max(40)
      .refine((value) => !!parseShortcode(value))
      .optional()
      .catch(undefined),
    piRun: runShortcode.optional().catch(undefined),
    tab: z
      .enum(["decide", "laptop", "engineering"])
      .optional()
      .catch(undefined),
    /** Filter Needs you (and its group detail) to one entity domain. */
    domain: needsYouDomainSchema.optional().catch(undefined),
    question: z.uuid().optional().catch(undefined),
    /** A Needs you cluster key to review question by question. */
    cluster: z.string().min(1).max(512).optional().catch(undefined),
    /** Arrived from a retired Jobs link, which the page explains once. */
    from: z.literal("jobs").optional().catch(undefined),
    /** Deep-linked Impact Ledger item key on the Engineering tab. */
    focus: z.string().max(200).optional().catch(undefined),
  }),
  loaderDeps: ({ search }) => ({
    cluster: search.cluster,
    question: search.question,
    domain: search.domain,
    decide:
      !search.piRecord &&
      !search.piRun &&
      (!search.tab || search.tab === "decide"),
  }),
  loader: ({ context, deps }) => {
    if (isLikelyDuplicatesCluster(deps.cluster)) {
      void context.queryClient.prefetchQuery(duplicates.list.queryOptions({}));
      return;
    }
    if (deps.cluster || deps.question) return;
    void context.queryClient.prefetchQuery(workQueue.status.queryOptions({}));
    if (deps.decide) {
      void context.queryClient.prefetchInfiniteQuery(
        machinery.needsYou.infiniteQueryOptions(
          {
            limit: GROUPS_PER_PAGE,
            ...(deps.domain ? { domain: deps.domain } : {}),
          },
          {
            pageParamSchema: z.number().int().nonnegative(),
            initialPageParam: 0,
            page: (input, offset) => ({ ...input, offset }),
            getNextPageParam: (last, _pages, offset) =>
              offset + GROUPS_PER_PAGE < last.clusterCount
                ? offset + GROUPS_PER_PAGE
                : undefined,
          },
        ),
      );
    }
  },
  head: () => ({ meta: [{ title: pageTitle("Work") }] }),
  component: WorkRoutePage,
});
