import { useQuery, type QueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";

import {
  NeedsYou,
  needsYouSummaryQueryOptions,
} from "~/entity/machinery/needs-you";
import { workQueue } from "~/integrations/tanstack-query/generated/domains/workQueue.gen";
import { formatCount } from "~/lib/number-format";
import { useHydrated } from "~/ui/hooks/use-hydrated";
import { Stack } from "~/ui/layout/stack";

const STATUS_INPUT = {};
const statusQueryOptions = () => ({
  ...workQueue.status.queryOptions(STATUS_INPUT),
  refetchInterval: false as const,
});

/** The page's first-screen reads, started by the route loader. */
export function prefetchWorkPage(queryClient: QueryClient) {
  return Promise.allSettled([
    queryClient.prefetchQuery(statusQueryOptions()),
    queryClient.prefetchQuery(needsYouSummaryQueryOptions()),
  ]);
}

/**
 * Stuck background work is the operator's: the household sees one calm line
 * and System → Pipelines holds the diagnostics.
 */
function QuietRetries() {
  const { data } = useQuery(statusQueryOptions());
  // The loader's status read is not awaited: the server renders before it
  // lands, the client's first render already holds it. Hold the line back
  // until hydration so both renders agree.
  const hydrated = useHydrated();
  const stuck = hydrated ? (data?.stuckCount ?? 0) : 0;
  if (!stuck) return null;
  return (
    <p className="text-muted-foreground" data-testid="work-quiet-retries">
      <Link to="/system/pipelines" className="text-link hover:underline">
        {stuck === 1
          ? "1 background item is retrying quietly"
          : `${formatCount(stuck)} background items are retrying quietly`}
      </Link>
      ; nothing for you to do.
    </p>
  );
}

/** The household's questions, answered in place. */
export function WorkPage({ fromRetiredJobs }: { fromRetiredJobs: boolean }) {
  return (
    <Stack gap="lg">
      {fromRetiredJobs ? (
        <p className="max-w-prose text-muted-foreground">
          Open a record's machinery to inspect its scopes, Asks and Passes.
        </p>
      ) : null}
      <NeedsYou />
      <QuietRetries />
    </Stack>
  );
}
