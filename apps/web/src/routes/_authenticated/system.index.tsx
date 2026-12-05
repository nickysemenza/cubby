import { createFileRoute } from "@tanstack/react-router";

import { REFERENTIAL_LIVENESS_INPUT } from "~/entity/entity-integrity";
import { Page } from "~/entity/page/page";
import { executionMetricsQueryOptions } from "~/features/system/execution-metrics";
import { scheduledJobsQueryOptions } from "~/features/system/scheduled-jobs";
import { SystemOverview } from "~/features/system/system-overview";
import { integrityProblems } from "~/integrations/tanstack-query/generated/domains/integrityProblems.gen";
import { workQueue } from "~/integrations/tanstack-query/generated/domains/workQueue.gen";
import { pageTitle } from "~/lib/page-title";

export const Route = createFileRoute("/_authenticated/system/")({
  loader: ({ context }) => {
    const { queryClient } = context;
    void Promise.allSettled([
      queryClient.prefetchQuery(scheduledJobsQueryOptions()),
      queryClient.prefetchQuery(workQueue.status.queryOptions({})),
      queryClient.prefetchQuery(
        integrityProblems.getByType.queryOptions(REFERENTIAL_LIVENESS_INPUT),
      ),
      queryClient.prefetchQuery(executionMetricsQueryOptions()),
    ]);
  },
  component: SystemRoute,
  head: () => ({ meta: [{ title: pageTitle("System") }] }),
});

function SystemRoute() {
  return (
    <Page
      variant="list"
      title="System"
      layout="full"
      bodyGutter="standard"
      canvas
    >
      <SystemOverview />
    </Page>
  );
}
