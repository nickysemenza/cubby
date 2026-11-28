import { createFileRoute } from "@tanstack/react-router";
import { z } from "zod";

import { Page } from "~/entity/page/page";
import { WorkPage } from "~/features/activity/work-page";
import { pageTitle } from "~/lib/page-title";

export const Route = createFileRoute("/_authenticated/work/")({
  validateSearch: z.object({
    /** Arrived from a retired Jobs link, which the page explains once. */
    from: z.literal("jobs").optional().catch(undefined),
  }),
  head: () => ({ meta: [{ title: pageTitle("Work") }] }),
  component: WorkRoute,
});

function WorkRoute() {
  const { from } = Route.useSearch();
  return (
    <Page variant="list" title="Work" layout="full" bodyGutter="standard">
      <WorkPage fromRetiredJobs={from === "jobs"} />
    </Page>
  );
}
