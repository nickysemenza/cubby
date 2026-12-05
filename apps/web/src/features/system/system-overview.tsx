import type { ScheduledJob } from "@cubby/schemas/scheduled-jobs";
import { useQuery } from "@tanstack/react-query";
import { Link, type LinkProps } from "@tanstack/react-router";
import type { ReactNode } from "react";

import { REFERENTIAL_LIVENESS_INPUT } from "~/entity/entity-integrity";
import { integrityProblems } from "~/integrations/tanstack-query/generated/domains/integrityProblems.gen";
import { workQueue } from "~/integrations/tanstack-query/generated/domains/workQueue.gen";
import { formatCompactRelative, formatInstant } from "~/lib/date-format";
import { formatDuration } from "~/lib/format-duration";
import { formatCount } from "~/lib/number-format";
import { useDisplayNow } from "~/ui/hooks/use-display-now";
import { Skeleton } from "~/ui/primitives/skeleton";
import { type KeyNumber, KeyNumbers } from "~/ui/records/key-numbers";

import { executionMetricsQueryOptions } from "./execution-metrics";
import { scheduledJobsQueryOptions } from "./scheduled-jobs";

const SOURCE_JOBS = ["mailbox-discovery", "shop-sync", "order-history-sync"];

const OUTCOME_WORD = {
  done: "done",
  running: "running",
  waiting: "waiting",
  failed: "failed",
  never: "not run",
  unobserved: "on demand",
} as const satisfies Record<ScheduledJob["outcome"], string>;

/**
 * One operating area: its name links to its tab, its figures come from the
 * area's own live read. The grid is the frame a live system map will fill.
 */
function AreaCard({
  title,
  to,
  caption,
  items,
  pending,
}: {
  title: string;
  to: NonNullable<LinkProps["to"]>;
  caption: ReactNode;
  items: readonly KeyNumber[] | undefined;
  pending: boolean;
}) {
  return (
    <section
      aria-label={title}
      className="flex min-w-0 flex-col gap-2 rounded-xl border border-border bg-card p-3"
    >
      <header className="flex items-baseline justify-between gap-2">
        <h2 className="text-lg font-semibold">
          <Link to={to} className="hover:underline">
            {title}
          </Link>
        </h2>
        <span className="truncate text-xs text-muted-foreground">
          {caption}
        </span>
      </header>
      {items ? (
        <KeyNumbers layout="tallies" label={`${title} figures`} items={items} />
      ) : pending ? (
        <Skeleton className="h-10 w-full" />
      ) : (
        <p className="text-muted-foreground">Unavailable right now.</p>
      )}
    </section>
  );
}

/** Live status of Sources, Pipelines, Quality and Infra, each a step from its tab. */
export function SystemOverview() {
  const now = useDisplayNow();
  const schedule = useQuery(scheduledJobsQueryOptions());
  const status = useQuery({
    ...workQueue.status.queryOptions({}),
    refetchInterval: false,
  });
  const liveness = useQuery({
    ...integrityProblems.getByType.queryOptions(REFERENTIAL_LIVENESS_INPUT),
    select: (result) => result.items.length,
  });
  const execution = useQuery(executionMetricsQueryOptions());

  const jobs = schedule.data?.jobs ?? [];
  const sourceJobs = jobs.filter((job) => SOURCE_JOBS.includes(job.key));
  const failedJobs = jobs.filter((job) => job.outcome === "failed").length;
  const nextTick = schedule.data?.nextTickAt;
  const wakes = execution.data?.neonTimeline ?? [];
  const quietWakes = wakes.reduce(
    (total, hour) => total + hour.quietRoutineWakes,
    0,
  );
  const slowestP95 = Math.max(
    0,
    ...(execution.data?.passes.map((pass) => pass.durationMsP95) ?? []),
  );

  return (
    <div className="grid gap-3 md:grid-cols-2">
      <AreaCard
        title="Sources"
        to="/system/sources"
        caption={
          schedule.data?.lastMailCheck
            ? `Last mail check ${schedule.data.lastMailCheck}`
            : "Mail, Shop and order history"
        }
        pending={schedule.isPending}
        items={
          schedule.data
            ? sourceJobs.map((job) => ({
                id: job.key,
                label: job.label,
                value: OUTCOME_WORD[job.outcome],
                tone: job.outcome === "failed" ? "destructive" : undefined,
              }))
            : undefined
        }
      />
      <AreaCard
        title="Pipelines"
        to="/system/pipelines"
        caption={
          nextTick
            ? `Next tick ${formatInstant(nextTick, "clock")} PT${now === undefined ? "" : ` · ${formatCompactRelative(nextTick, now)}`}`
            : "Kernel work and the schedule"
        }
        pending={status.isPending || schedule.isPending}
        items={
          status.data
            ? [
                {
                  label: "Stuck",
                  value: formatCount(status.data.stuckCount),
                  tone: status.data.stuckCount ? "warning" : undefined,
                },
                {
                  label: "Needs you",
                  value: formatCount(status.data.needsYouCount),
                },
                {
                  label: "Failed jobs",
                  value: schedule.data ? formatCount(failedJobs) : "—",
                  tone: failedJobs ? "destructive" : undefined,
                },
                {
                  label: "Last finished",
                  value:
                    status.data.lastFinishedAt && now !== undefined
                      ? formatCompactRelative(status.data.lastFinishedAt, now)
                      : "—",
                },
              ]
            : undefined
        }
      />
      <AreaCard
        title="Quality"
        to="/system/quality"
        caption="Referential liveness"
        pending={liveness.isPending}
        items={
          liveness.data === undefined
            ? undefined
            : [
                {
                  label: "Dangling references",
                  value: formatCount(liveness.data),
                  tone: liveness.data ? "warning" : undefined,
                },
              ]
        }
      />
      <AreaCard
        title="Infra"
        to="/system/infra"
        caption="Last 24 hours"
        pending={execution.isPending}
        items={
          execution.data
            ? [
                {
                  label: "Database wakes",
                  value: formatCount(
                    wakes.reduce((total, hour) => total + hour.wakeCount, 0),
                  ),
                },
                {
                  label: "Quiet-hour wakes",
                  value: formatCount(quietWakes),
                  tone: quietWakes ? "destructive" : undefined,
                },
                {
                  label: "Slowest p95",
                  value: slowestP95 ? formatDuration(slowestP95) : "—",
                },
                {
                  label: "Funding-paused",
                  value: formatCount(execution.data.fundingPausedRuns),
                  tone: execution.data.fundingPausedRuns
                    ? "warning"
                    : undefined,
                },
              ]
            : undefined
        }
      />
    </div>
  );
}
