import { entitySchema } from "@cubby/schemas/entity";
import { runShortcode } from "@cubby/schemas/identifiers";
import { needsYouDomainSchema } from "@cubby/schemas/needs-you";
import { parseShortcode } from "@cubby/schemas/values/shortcode";
import { createFileRoute, redirect } from "@tanstack/react-router";
import { z } from "zod";

import { WorkRoutePage } from "#web/route-page/activity/ui/pages/work-route-pages";
import { workAllRecordsSearchFields } from "~/domains/activity/ui/work-all-records-model";
import { workDecisionsQuery } from "~/domains/activity/ui/work-decisions-query";
import { isLikelyDuplicatesCluster } from "~/entity/machinery/likely-duplicates-model";
import { duplicates } from "~/integrations/tanstack-query/generated/domains/duplicates.gen";
import { pageTitle } from "~/lib/page-title";

const record = z
  .string()
  .max(40)
  .transform((value) => parseShortcode(value)?.shortcode)
  .optional()
  .catch(undefined);

export const Route = createFileRoute("/_authenticated/work/")({
  validateSearch: z.object({
    /** The record whose casebook is open in the ledger. */
    record,
    query: z.string().trim().min(1).max(200).optional().catch(undefined),
    state: z
      .enum(["active", "eligible", "open", "waiting", "off", "decision"])
      .optional()
      .catch(undefined),
    resource: z.string().min(1).max(120).optional().catch(undefined),
    entity: entitySchema.optional().catch(undefined),
    sort: z
      .enum([
        "rank",
        "work",
        "source",
        "score",
        "gain",
        "waiting",
        "amount",
        "next",
      ])
      .optional()
      .catch(undefined),
    descending: z.boolean().optional().catch(undefined),
    knownGain: z.boolean().optional().catch(undefined),
    group: z.boolean().optional().catch(undefined),
    possible: z.boolean().optional().catch(undefined),
    item: z.string().max(240).optional().catch(undefined),
    piRecord: z
      .string()
      .max(40)
      .refine((value) => !!parseShortcode(value))
      .optional()
      .catch(undefined),
    piRun: runShortcode.optional().catch(undefined),
    tab: z
      .enum([
        "records",
        "checklists",
        "receipts",
        "decide",
        "laptop",
        "engineering",
      ])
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
    ...workAllRecordsSearchFields,
  }),
  beforeLoad: ({ search }) => {
    if (search.tab === "laptop" || search.tab === "engineering") {
      // oxlint-disable-next-line typescript/only-throw-error -- TanStack Router redirect control flow
      throw redirect({
        to: "/system/background",
        search: { view: "retailers", retailerLane: search.tab },
        replace: true,
      });
    }
  },
  loaderDeps: ({ search }) => ({
    cluster: search.cluster,
    question: search.question,
    domain: search.domain,
    decide:
      !search.piRecord &&
      !search.piRun &&
      (search.tab === "decide" || (!search.tab && Boolean(search.domain))),
  }),
  loader: ({ context, deps }) => {
    if (isLikelyDuplicatesCluster(deps.cluster)) {
      void context.queryClient.prefetchQuery(duplicates.list.queryOptions({}));
      return;
    }
    if (deps.cluster || deps.question) return;
    if (deps.decide) {
      void context.queryClient.prefetchInfiniteQuery(
        workDecisionsQuery({ domain: deps.domain }),
      );
    }
  },
  head: () => ({ meta: [{ title: pageTitle("Work") }] }),
  component: WorkRoutePage,
});
