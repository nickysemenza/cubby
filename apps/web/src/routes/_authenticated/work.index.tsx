import { Link, createFileRoute } from "@tanstack/react-router";
import { z } from "zod";

import { ClusterRecords } from "~/entity/machinery/needs-you";
import { Page } from "~/entity/page/page";
import { prefetchWorkPage, WorkPage } from "~/features/activity/work-page";
import { pageTitle } from "~/lib/page-title";

export const Route = createFileRoute("/_authenticated/work/")({
  validateSearch: z.object({
    cluster: z
      .string()
      .regex(/^[a-f0-9]{32}$/)
      .optional()
      .catch(undefined),
    /** Arrived from a retired Jobs link, which the page explains once. */
    from: z.literal("jobs").optional().catch(undefined),
  }),
  loaderDeps: ({ search }) => ({ cluster: search.cluster }),
  loader: ({ context, deps }) => {
    if (!deps.cluster) void prefetchWorkPage(context.queryClient);
    return { renderedAt: Date.now() };
  },
  head: () => ({ meta: [{ title: pageTitle("Work") }] }),
  component: WorkRoute,
});

function WorkRoute() {
  const { from, cluster } = Route.useSearch();
  const { renderedAt } = Route.useLoaderData();
  return (
    <Page
      variant="list"
      title={cluster ? "Review group" : "Work"}
      layout="full"
      bodyGutter="standard"
    >
      {cluster ? (
        <>
          <Link to="/work" search={{}} className="text-link hover:underline">
            All work
          </Link>
          <ClusterRecords key={cluster} cluster={cluster} />
        </>
      ) : (
        <WorkPage fromRetiredJobs={from === "jobs"} renderedAt={renderedAt} />
      )}
    </Page>
  );
}
