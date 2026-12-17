import type { WorkStatus } from "@cubby/schemas/work-status";
import { type QueryClient, useSuspenseQuery } from "@tanstack/react-query";

import { workQueue } from "~/integrations/tanstack-query/generated/domains/workQueue.gen";
import { formatInstant, formatRelative } from "~/lib/date-format";
import { formatCount } from "~/lib/number-format";
import { Button } from "~/ui/primitives/button";
import { ErrorDisplay } from "~/ui/primitives/error-display";
import { QuerySection } from "~/ui/primitives/query-section";
import { Skeleton } from "~/ui/primitives/skeleton";
import { Section } from "~/ui/surfaces/section";
import { Stack } from "~/ui/surfaces/stack";

import { ImpactLedger } from "./impact-ledger";

const STATUS_INPUT = {};
const statusQueryOptions = () => ({
  ...workQueue.status.queryOptions(STATUS_INPUT),
  refetchInterval: false as const,
});
const diagnosticsQueryOptions = () => workQueue.diagnostics.queryOptions({});

/** The pulse and stuck-work reads, started by the Pipelines loader. */
export function prefetchStuckWork(queryClient: QueryClient) {
  return Promise.allSettled([
    queryClient.prefetchQuery(statusQueryOptions()),
    queryClient.prefetchQuery(diagnosticsQueryOptions()),
  ]);
}

const useDiagnostics = () => useSuspenseQuery(diagnosticsQueryOptions());

function ago(at: string, now: number) {
  const relative = formatRelative(at, now);
  return relative === "now" ? "just now" : relative;
}

/**
 * Always-on verdict line distinguishing stuck work, degraded sources, quiet
 * hours, catching-up lag, healthy recent work, and truly idle/no-observations.
 */
function healthSentence(status: WorkStatus, now: number) {
  const stuck = status.stuckCount;
  const partial =
    !status.sources.runsAvailable || !status.sources.providersAvailable;
  const quietNote = status.quietHoursActive
    ? status.quietHoursUntil
      ? ` Quiet hours active until ${formatInstant(status.quietHoursUntil, "clock")} PT.`
      : " Quiet hours active."
    : "";
  const verdict = stuck
    ? `${partial ? "At least " : ""}${formatCount(stuck)} across stuck Runs and blocked providers.`
    : partial
      ? "Run or provider health unavailable."
      : status.behind
        ? "Catching up. Some totals and search results may lag for a while."
        : status.activeCount && status.activeCount > 0
          ? `No stuck Runs or blocked providers (${formatCount(status.activeCount)} active).`
          : status.activeCount === 0
            ? "Idle · no active or stuck Runs."
            : "No stuck Runs or blocked providers.";
  const completion = status.lastFinishedAt
    ? ` Last observed completion ${ago(status.lastFinishedAt, now)}.`
    : partial
      ? ""
      : " No observed completions yet.";
  return `${verdict}${quietNote}${completion}`;
}

/**
 * One line: whether work is stuck or catching up and when it last finished.
 * A failed read never claims all clear.
 */
export function HealthLine({ now }: { now: number }) {
  return (
    <QuerySection
      title="background status"
      fallback={
        <div className="flex min-h-5.5 items-center" aria-busy="true">
          <Skeleton className="h-4 w-96 max-w-full" />
        </div>
      }
    >
      <HealthSentence now={now} />
    </QuerySection>
  );
}

function HealthSentence({ now }: { now: number }) {
  const read = useSuspenseQuery(statusQueryOptions());
  const { data } = read;
  const partial =
    !data.sources.runsAvailable || !data.sources.providersAvailable;
  /* oxlint-disable jsx-a11y/prefer-tag-over-role -- The persistent health sentence is a paragraph. */
  return (
    <div>
      <p
        role="status"
        className="min-h-5.5 text-muted-foreground"
        data-testid="work-health"
      >
        {read.isError
          ? `Observed ${formatInstant(data.readAt, "timestampExact")}. `
          : ""}
        {healthSentence(data, now)}
      </p>
      {read.isError ? (
        <ErrorDisplay
          error={read.error}
          title="background status refresh"
          onRetry={() => void read.refetch()}
        />
      ) : partial ? (
        <Button
          size="xs"
          variant="outline"
          disabled={read.isFetching}
          onClick={() => void read.refetch()}
        >
          Retry Run and provider health
        </Button>
      ) : null}
    </div>
  );
  /* oxlint-enable jsx-a11y/prefer-tag-over-role */
}

function WorkDiagnostics({
  now,
  focus,
  onFocusChange,
}: {
  now?: number;
  focus?: string;
  onFocusChange?: (next: string | null) => void;
}) {
  const diagnostics = useDiagnostics();
  return (
    <ImpactLedger
      data={diagnostics.data}
      now={now ?? Date.parse(diagnostics.data.observedAt)}
      isError={diagnostics.isError}
      error={diagnostics.error}
      isFetching={diagnostics.isFetching}
      onRefetch={() => void diagnostics.refetch()}
      focus={focus}
      onFocusChange={onFocusChange}
    />
  );
}

/** Impact-sorted stuck work & projection backlog ledger, with a placeholder while diagnostics read. */
export function StuckWork({
  now,
  focus,
  onFocusChange,
}: {
  now?: number;
  focus?: string;
  onFocusChange?: (next: string | null) => void;
}) {
  return (
    <QuerySection
      title="impact ledger"
      fallback={
        <Section headingAs="h2" title="Impact ledger">
          <Stack gap="xs" aria-busy="true" aria-label="Loading impact ledger">
            <Skeleton className="h-7 w-full" />
            <Skeleton className="h-7 w-2/3" />
          </Stack>
        </Section>
      }
    >
      <WorkDiagnostics now={now} focus={focus} onFocusChange={onFocusChange} />
    </QuerySection>
  );
}
