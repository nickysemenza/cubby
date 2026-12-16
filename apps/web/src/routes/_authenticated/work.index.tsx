import { runShortcode } from "@cubby/schemas/identifiers";
import { parseShortcode } from "@cubby/schemas/values/shortcode";
import { Link, createFileRoute } from "@tanstack/react-router";
import { z } from "zod";

import {
  prefetchWorkPage,
  WorkPage,
  WorkQuestion,
} from "~/domains/activity/ui/work-page";
import { ClusterRecords } from "~/entity/machinery/needs-you";
import { Page } from "~/entity/page/page";
import { pageTitle } from "~/lib/page-title";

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
    /** A Needs you cluster key to review question by question. */
    question: z.uuid().optional(),
    cluster: z.string().min(1).max(512).optional().catch(undefined),
    /** Arrived from a retired Jobs link, which the page explains once. */
    from: z.literal("jobs").optional().catch(undefined),
  }),
  loaderDeps: ({ search }) => ({
    cluster: search.cluster,
    question: search.question,
    decide:
      !search.piRecord &&
      !search.piRun &&
      (!search.tab || search.tab === "decide"),
  }),
  loader: ({ context, deps }) => {
    if (!deps.cluster && !deps.question)
      void prefetchWorkPage(context.queryClient, deps.decide);
  },
  head: () => ({ meta: [{ title: pageTitle("Work") }] }),
  component: WorkRoute,
});

function WorkRoute() {
  const { from, cluster, question, tab, piRecord, piRun } = Route.useSearch();
  const navigate = Route.useNavigate();
  return (
    <Page
      variant="list"
      title={question ? "Review question" : cluster ? "Review group" : "Work"}
      layout="full"
      bodyGutter="standard"
    >
      {question || cluster ? (
        <>
          <Link to="/work" search={{}} className="text-link hover:underline">
            Back to Needs you
          </Link>
          {question ? (
            <WorkQuestion
              key={question}
              question={question}
              cluster={cluster}
            />
          ) : (
            cluster && <ClusterRecords key={cluster} cluster={cluster} />
          )}
        </>
      ) : (
        <WorkPage
          piRecord={piRecord}
          piRun={piRun}
          onStarted={(run) =>
            void navigate({ search: { piRun: runShortcode.parse(run) } })
          }
          fromRetiredJobs={from === "jobs"}
          tab={tab ?? "decide"}
          setTab={(next) =>
            void navigate({
              search: { tab: next === "decide" ? undefined : next },
            })
          }
        />
      )}
    </Page>
  );
}
