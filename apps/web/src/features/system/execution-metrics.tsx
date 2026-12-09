import type { ExecutionMetrics } from "@cubby/schemas/ai";
import { useQuery } from "@tanstack/react-query";
import { cn } from "cn";

import { useActionMutation } from "~/entity/hooks/use-action-mutation";
import { ai } from "~/integrations/tanstack-query/generated/domains/ai.gen";
import { aiFunding } from "~/integrations/tanstack-query/generated/domains/aiFunding.gen";
import { formatDuration } from "~/lib/format-duration";
import { formatCount } from "~/lib/number-format";
import { MeterBar } from "~/ui/data-ink/meter-bar";
import { StaticTable } from "~/ui/data-ink/table/static-table";
import { Facts } from "~/ui/domain/facts";
import { Badge } from "~/ui/primitives/badge";
import { Button } from "~/ui/primitives/button";
import { ErrorDisplay } from "~/ui/primitives/error-display";
import { Skeleton } from "~/ui/primitives/skeleton";
import { Row } from "~/ui/surfaces/row";
import { Section } from "~/ui/surfaces/section";
import { Stack } from "~/ui/surfaces/stack";

export const executionMetricsQueryOptions = () =>
  ai.executionMetrics.queryOptions(undefined);

const NUM = "font-mono tabular-nums text-right whitespace-nowrap";
const NUM_HEAD = "text-right";

/** 23:00–07:00 Pacific: routine work holds, so a wake here is unexpected. */
const isQuietHour = (pacificHour: number) =>
  pacificHour >= 23 || pacificHour < 7;

const sum = (values: readonly number[]) =>
  values.reduce((total, value) => total + value, 0);

/** Pass page timings, slowest p95 first. */
function PassTimings({ passes }: { passes: ExecutionMetrics["passes"] }) {
  const rows = passes.toSorted((a, b) => b.durationMsP95 - a.durationMsP95);
  return (
    <Section headingAs="h3" compact title="Pass pages" count={rows.length}>
      <StaticTable
        rows={rows}
        rowKey={(row) => row.name}
        emptyMessage="No Pass pages recorded in this window."
        columns={[
          {
            id: "name",
            header: "Pass",
            rowHeader: true,
            cellClassName: "font-mono",
            cell: (row) => row.name,
          },
          {
            id: "pages",
            header: "Pages",
            headClassName: NUM_HEAD,
            cellClassName: NUM,
            cell: (row) => formatCount(row.pages),
          },
          {
            id: "p50",
            header: "p50",
            headClassName: NUM_HEAD,
            cellClassName: NUM,
            cell: (row) => formatDuration(row.durationMsP50),
          },
          {
            id: "p95",
            header: "p95",
            headClassName: NUM_HEAD,
            cellClassName: NUM,
            cell: (row) => formatDuration(row.durationMsP95),
          },
          {
            id: "errors",
            header: "Errors",
            headClassName: NUM_HEAD,
            cellClassName: NUM,
            cell: (row) =>
              row.errors ? (
                <span className="text-destructive">
                  {formatCount(row.errors)}
                </span>
              ) : (
                <span className="text-muted-foreground">0</span>
              ),
          },
        ]}
      />
    </Section>
  );
}

const WAKE_SOURCE_LABEL = {
  queue: "Queue",
  continuation: "Continuation",
  cron: "Cron",
} as const;

function WakeSources({ wakes }: { wakes: ExecutionMetrics["wakes"] }) {
  return (
    <Section headingAs="h3" compact title="Wake sources">
      <StaticTable
        rows={wakes}
        rowKey={(row) => row.source}
        emptyMessage="No wakes recorded in this window."
        columns={[
          {
            id: "source",
            header: "Source",
            rowHeader: true,
            cell: (row) => WAKE_SOURCE_LABEL[row.source],
          },
          {
            id: "count",
            header: "Wakes",
            headClassName: NUM_HEAD,
            cellClassName: NUM,
            cell: (row) => formatCount(row.count),
          },
          {
            id: "fallback",
            header: "Cron fallback",
            headClassName: NUM_HEAD,
            cellClassName: NUM,
            cell: (row) => formatCount(row.cronFallbackCount),
          },
        ]}
      />
    </Section>
  );
}

const LANE_LABEL = {
  money: "Money",
  catalog: "Catalog",
  mail: "Mail",
  media: "Media",
};

/** Household write-gate waits by lane; the bar is relative to the busiest lane. */
function LaneContention({
  lanes,
}: {
  lanes: ExecutionMetrics["laneContention"];
}) {
  const max = Math.max(1, ...lanes.map((lane) => lane.count));
  return (
    <Section headingAs="h3" compact title="Lane gate contention">
      <StaticTable
        rows={lanes}
        rowKey={(row) => row.lane}
        emptyMessage="No gate contention in this window."
        columns={[
          {
            id: "lane",
            header: "Lane",
            rowHeader: true,
            cell: (row) => LANE_LABEL[row.lane],
          },
          {
            id: "waits",
            header: "Waits",
            headClassName: NUM_HEAD,
            cellClassName: NUM,
            cell: (row) => formatCount(row.count),
          },
          {
            id: "heat",
            header: <span className="sr-only">Relative contention</span>,
            headClassName: "w-1/2",
            cell: (row) => (
              <MeterBar
                value={row.count}
                max={max}
                fillClassName="bg-warning-ink/70"
              />
            ),
          },
        ]}
      />
    </Section>
  );
}

/**
 * The last 24 hours of database wakes by Pacific hour. Quiet hours are
 * shaded; a routine wake inside them is marked as unexpected.
 */
function NeonTimeline({
  timeline,
  quietWakes,
}: {
  timeline: ExecutionMetrics["neonTimeline"];
  quietWakes: ExecutionMetrics["quietWakes"];
}) {
  const max = Math.max(1, ...timeline.map((hour) => hour.wakeCount));
  const unexpectedRoutine = sum(timeline.map((hour) => hour.quietRoutineWakes));
  const quietNoProgress = sum(
    timeline.map((hour) => hour.quietNoProgressClaims),
  );
  const total = sum(timeline.map((hour) => hour.wakeCount));
  const captionParts = [
    unexpectedRoutine
      ? `${formatCount(unexpectedRoutine)} routine ${unexpectedRoutine === 1 ? "wake" : "wakes"} during quiet hours`
      : null,
    quietNoProgress
      ? `${formatCount(quietNoProgress)} no-progress pass ${quietNoProgress === 1 ? "claim" : "claims"} during quiet hours`
      : null,
  ].filter(Boolean);
  const quietClientWakes = sum(
    quietWakes.filter((row) => !row.routine).map((row) => row.invocations),
  );
  const caption = captionParts.length
    ? captionParts.join(" · ")
    : quietClientWakes
      ? `No routine wakes during quiet hours; ${formatCount(quietClientWakes)} interactive or client ${quietClientWakes === 1 ? "wake" : "wakes"}`
      : "No unexpected wakes during quiet hours";
  return (
    <Section
      headingAs="h3"
      compact
      title="Database wakes, last 24 hours"
      caption={caption}
    >
      {/* oxlint-disable jsx-a11y/prefer-tag-over-role -- A drawn bar chart is one image to assistive tech; its label carries the totals. */}
      <div
        role="img"
        aria-label={`${formatCount(total)} wakes in 24 hours; ${formatCount(unexpectedRoutine)} routine wakes and ${formatCount(quietNoProgress)} no-progress pass claims during quiet hours`}
        className="grid h-20 grid-cols-24 items-end gap-px border-b border-border"
      >
        {timeline.map((hour) => {
          const quiet = isQuietHour(hour.pacificHour);
          const flagged =
            hour.quietRoutineWakes > 0 || hour.quietNoProgressClaims > 0;
          return (
            <div
              key={hour.hour}
              title={`${String(hour.pacificHour).padStart(2, "0")}:00 PT · ${formatCount(hour.wakeCount)} wakes · max acquire ${formatDuration(hour.maxAcquireMs)}${hour.quietRoutineWakes ? ` · ${formatCount(hour.quietRoutineWakes)} routine during quiet hours` : ""}${hour.quietNoProgressClaims ? ` · ${formatCount(hour.quietNoProgressClaims)} no-progress pass claims during quiet hours` : ""}`}
              className={cn(
                "flex h-full flex-col justify-end",
                quiet && "bg-muted",
              )}
            >
              <div
                className={cn(
                  "w-full rounded-t-[2px]",
                  flagged ? "bg-destructive" : "bg-muted-foreground/60",
                )}
                style={{
                  height: hour.wakeCount
                    ? `${Math.max(4, (hour.wakeCount / max) * 100)}%`
                    : 0,
                }}
              />
            </div>
          );
        })}
      </div>
      {/* oxlint-enable jsx-a11y/prefer-tag-over-role */}
      <div className="grid grid-cols-24 gap-px font-mono text-xs text-muted-foreground tabular-nums">
        {timeline.map((hour) => (
          <span key={hour.hour} className="text-center">
            {hour.pacificHour % 6 === 0
              ? String(hour.pacificHour).padStart(2, "0")
              : ""}
          </span>
        ))}
      </div>
    </Section>
  );
}

/** Every route that woke the database during quiet hours, routine work first. */
function QuietWakes({ wakes }: { wakes: ExecutionMetrics["quietWakes"] }) {
  const rows = wakes.toSorted(
    (a, b) => Number(b.routine) - Number(a.routine) || b.queries - a.queries,
  );
  return (
    <Section
      headingAs="h3"
      compact
      title="Quiet-hours DB wakes"
      count={rows.length}
    >
      <StaticTable
        rows={rows}
        rowKey={(row) => `${row.route}:${row.workload}:${row.operations}`}
        emptyMessage="No database wakes recorded during quiet hours in this window."
        columns={[
          {
            id: "route",
            header: "Route",
            rowHeader: true,
            cellClassName: "font-mono",
            cell: (row) => row.route,
          },
          {
            id: "workload",
            header: "Workload",
            cellClassName: "font-mono",
            cell: (row) => row.workload,
          },
          {
            id: "operations",
            header: "Operations",
            cellClassName: "font-mono text-muted-foreground",
            cell: (row) => row.operations || "—",
          },
          {
            id: "routine",
            header: "Kind",
            cell: (row) =>
              row.routine ? (
                <Badge variant="warning" size="sm">
                  Routine
                </Badge>
              ) : (
                <span className="text-muted-foreground">
                  Interactive/client
                </span>
              ),
          },
          {
            id: "invocations",
            header: "Invocations",
            headClassName: NUM_HEAD,
            cellClassName: NUM,
            cell: (row) => formatCount(row.invocations),
          },
          {
            id: "queries",
            header: "Queries",
            headClassName: NUM_HEAD,
            cellClassName: NUM,
            cell: (row) => formatCount(row.queries),
          },
          {
            id: "acquires",
            header: "Acquires",
            headClassName: NUM_HEAD,
            cellClassName: NUM,
            cell: (row) => formatCount(row.acquires),
          },
          {
            id: "maxAcquire",
            header: "Max acquire",
            headClassName: NUM_HEAD,
            cellClassName: NUM,
            cell: (row) => formatDuration(row.maxAcquireMs),
          },
        ]}
      />
    </Section>
  );
}

/** Queue and scheduled workloads by database cost, heaviest first. */
function QueueWorkloads({
  workloads,
}: {
  workloads: ExecutionMetrics["queueWorkloads"];
}) {
  const rows = workloads.toSorted((a, b) => b.totalQueryMs - a.totalQueryMs);
  return (
    <Section
      headingAs="h3"
      compact
      title="Queue & scheduled DB workloads"
      count={rows.length}
    >
      <StaticTable
        rows={rows}
        rowKey={(row) => `${row.workload}:${row.route}`}
        emptyMessage="No queue or scheduled database work recorded in this window."
        columns={[
          {
            id: "workload",
            header: "Workload",
            rowHeader: true,
            cellClassName: "font-mono",
            cell: (row) => row.workload,
          },
          {
            id: "route",
            header: "Route",
            cellClassName: "font-mono text-muted-foreground",
            cell: (row) => row.route,
          },
          {
            id: "invocations",
            header: "Invocations",
            headClassName: NUM_HEAD,
            cellClassName: NUM,
            cell: (row) => formatCount(row.invocations),
          },
          {
            id: "queries",
            header: "Queries",
            headClassName: NUM_HEAD,
            cellClassName: NUM,
            cell: (row) => formatCount(row.queries),
          },
          {
            id: "acquires",
            header: "Acquires",
            headClassName: NUM_HEAD,
            cellClassName: NUM,
            cell: (row) => formatCount(row.acquires),
          },
          {
            id: "totalQuery",
            header: "Total query time",
            headClassName: NUM_HEAD,
            cellClassName: NUM,
            cell: (row) => formatDuration(row.totalQueryMs),
          },
        ]}
      />
    </Section>
  );
}

function AskTiers({ asks }: { asks: ExecutionMetrics["asks"] }) {
  const rows = asks.toSorted((a, b) => b.calls - a.calls);
  return (
    <Section headingAs="h3" compact title="AI Asks by tier and rung">
      <StaticTable
        rows={rows}
        rowKey={(row) => `${row.feature}:${row.tier}:${row.rung}`}
        emptyMessage="No Asks recorded in this window."
        columns={[
          {
            id: "feature",
            header: "Feature",
            rowHeader: true,
            cellClassName: "font-mono",
            cell: (row) => row.feature,
          },
          { id: "tier", header: "Tier", cell: (row) => row.tier },
          { id: "rung", header: "Rung", cell: (row) => row.rung },
          {
            id: "calls",
            header: "Calls",
            headClassName: NUM_HEAD,
            cellClassName: NUM,
            cell: (row) => formatCount(row.calls),
          },
          {
            id: "limited",
            header: "Rate limited",
            headClassName: NUM_HEAD,
            cellClassName: NUM,
            cell: (row) => formatCount(row.rateLimited),
          },
        ]}
      />
    </Section>
  );
}

/** Funding-paused import Runs and the one action that resumes them. */
function FundingPaused({ count }: { count: number }) {
  const redispatch = useActionMutation({
    mutationFn: () =>
      aiFunding.redispatchFundingPausedImports.mutationOptions(),
    success: (result: { resumed: number }) =>
      result.resumed
        ? `Resumed ${formatCount(result.resumed)} ${result.resumed === 1 ? "Run" : "Runs"}`
        : "No Run could resume yet",
    error: "Couldn't resume funding-paused Runs",
  });
  return (
    <Row gap="sm" align="center">
      <span className="font-mono tabular-nums">{formatCount(count)}</span>
      {count ? (
        <Button
          size="xs"
          variant="outline"
          disabled={redispatch.isPending}
          onClick={() => redispatch.mutate({})}
        >
          {redispatch.isPending ? "Resuming…" : "Resume now"}
        </Button>
      ) : null}
    </Row>
  );
}

/** Execution telemetry: Neon wakes and their quiet-hours sources, queue workloads, Pass timings, wakes, gate contention, Asks and funding pauses. */
export function ExecutionMetricsSection() {
  const read = useQuery(executionMetricsQueryOptions());
  const data = read.data;
  return (
    <Section headingAs="h2" title="Execution">
      {read.isError ? (
        <ErrorDisplay
          title="execution metrics"
          error={read.error}
          onRetry={() => void read.refetch()}
        />
      ) : !data ? (
        <Stack gap="xs" aria-busy="true" aria-label="Loading execution metrics">
          <Skeleton className="h-5.5 w-full" />
          <Skeleton className="h-20 w-full" />
          <Skeleton className="h-5.5 w-2/3" />
        </Stack>
      ) : (
        <Stack gap="lg">
          <Facts
            layout="inline"
            facts={[
              {
                label: "Pass pages",
                value: formatCount(sum(data.passes.map((pass) => pass.pages))),
                className: "font-mono tabular-nums",
              },
              {
                label: "Wakes",
                value: formatCount(sum(data.wakes.map((wake) => wake.count))),
                className: "font-mono tabular-nums",
              },
              {
                label: "Cron fallbacks",
                value: formatCount(
                  sum(data.wakes.map((wake) => wake.cronFallbackCount)),
                ),
                className: "font-mono tabular-nums",
              },
              {
                label: "Gate waits",
                value: formatCount(
                  sum(data.laneContention.map((lane) => lane.count)),
                ),
                className: "font-mono tabular-nums",
              },
              {
                label: "Funding-paused Runs",
                value: <FundingPaused count={data.fundingPausedRuns} />,
              },
            ]}
          />
          <NeonTimeline
            timeline={data.neonTimeline}
            quietWakes={data.quietWakes}
          />
          <QuietWakes wakes={data.quietWakes} />
          <QueueWorkloads workloads={data.queueWorkloads} />
          <PassTimings passes={data.passes} />
          <div className="grid gap-6 lg:grid-cols-2">
            <WakeSources wakes={data.wakes} />
            <LaneContention lanes={data.laneContention} />
          </div>
          <AskTiers asks={data.asks} />
        </Stack>
      )}
    </Section>
  );
}
