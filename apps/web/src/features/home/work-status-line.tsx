import { countLabel } from "@cubby/shared/pluralize";
import {
  type QueryClient,
  useQueryClient,
  useSuspenseQuery,
} from "@tanstack/react-query";
import { CatchBoundary, Link } from "@tanstack/react-router";
import { Suspense } from "react";

import { compileEntityListInput, entityListFor } from "~/entity/entity-list";
import { useEntityMetadata } from "~/entity/metadata";
import { workQueue } from "~/integrations/tanstack-query/generated/domains/workQueue.gen";

/** Background health; the route loader starts it. */
export const workStatusQueryOptions = () => ({
  ...workQueue.status.queryOptions({}),
  refetchInterval: false as const,
});

/** How many Runs are going; needs the Run metadata the loader admits first. */
export const runningRunsQueryOptions = (queryClient: QueryClient) => ({
  ...entityListFor("run").queryOptions(
    compileEntityListInput(
      queryClient,
      "run",
      { status: "running" },
      { pageSize: 1 },
    ),
  ),
  refetchInterval: false as const,
});

/**
 * Work as one line under the date: how many Runs are going and whether
 * background work is healthy. It never polls; the line links to Work. It sits
 * in the header's paragraph, so a failed read is a line, not a block.
 */
export function WorkStatusLine() {
  return (
    <CatchBoundary
      getResetKey={() => "work-status"}
      errorComponent={WorkStatusUnknown}
    >
      <Suspense fallback={<span aria-hidden>&nbsp;</span>}>
        <WorkStatus />
      </Suspense>
    </CatchBoundary>
  );
}

const WorkStatusUnknown = () => (
  <Link to="/work" className="rounded-sm hover:underline">
    Work status unknown
  </Link>
);

function WorkStatus() {
  const queryClient = useQueryClient();
  useEntityMetadata("run");
  const { data: status } = useSuspenseQuery(workStatusQueryOptions());
  const { data: running } = useSuspenseQuery(
    runningRunsQueryOptions(queryClient),
  );
  const runs = running.meta.totalCount;
  const stuck = status.stuckCount;
  const health =
    stuck > 0
      ? `${countLabel(stuck, "item", { formatted: true })} stuck`
      : status.behind
        ? "catching up"
        : "healthy";
  return (
    <span className="inline-flex flex-wrap items-center gap-x-3 gap-y-1">
      <Link
        to="/work"
        className="inline-flex items-center gap-1.5 rounded-sm outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring"
      >
        <span
          aria-hidden
          className={`size-1.5 rounded-full ${stuck > 0 ? "bg-warning-ink" : "bg-info"}`}
        />
        {runs !== undefined && runs > 0
          ? `${countLabel(runs, "Run", { formatted: true })} running · ${health}`
          : `Work is ${health}`}
      </Link>
      <Link
        to="/work/queue"
        search={{ view: "agent" }}
        className="rounded-sm hover:underline focus-visible:ring-2 focus-visible:ring-ring"
      >
        Agent work
      </Link>
    </span>
  );
}
