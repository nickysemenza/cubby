import type { RecordStage as KernelStage } from "@cubby/schemas/field-provenance";
import {
  SYNC_ACTIVITY_BUCKET_MS,
  type SyncActivityBucket,
  type SyncActivityDay,
} from "@cubby/schemas/sync-activity";
import {
  QUIET_HOURS_END,
  QUIET_HOURS_START,
} from "@cubby/schemas/values/client-constants";
import { Link } from "@tanstack/react-router";
import { cn } from "cn";
import { type ReactNode, useMemo } from "react";

import type { SourceId } from "~/domains/system/ui/sources/source-recovery-model";
import type { SourcesView } from "~/domains/system/ui/sources/sources-search";
import {
  formatCalendarDay,
  formatCompactRelative,
  formatInstant,
} from "~/lib/date-format";
import { formatDuration } from "~/lib/format-duration";
import { formatCount } from "~/lib/number-format";
import { LivelineCard } from "~/ui/data-ink/liveline-chart";
import { EChartSparkBars } from "~/ui/data-ink/spark-echarts";
import { StateBadge } from "~/ui/domain/state-badge";
import { Row } from "~/ui/surfaces/row";

const HOUR_MS = 3_600_000;
/**
 * Unattended work rests through quiet hours, so a gap that long is routine;
 * an hour past it the job has stopped moving.
 */
const STALLED_AFTER_MS =
  (24 - QUIET_HOURS_START + QUIET_HOURS_END + 1) * HOUR_MS;

export type SyncJobState = {
  label: string;
  stage: KernelStage;
  reason?: string;
  /** Draws the stalled badge in place of `label`. */
  stalled?: boolean;
};

export type SyncFigure = {
  value: ReactNode;
  detail?: ReactNode;
  title?: string;
  tone?: "warning" | "destructive";
};

/** One figure per ledger column; a figure the source has no data for is absent. */
const COLUMNS = [
  ["moved", "Last moved"],
  ["progress", "Progress"],
  ["pace", "Pace"],
  ["limits", "Limits"],
] as const;

export type SyncJob = {
  name: string;
  state: SyncJobState;
  /** The Run behind the job, or a line about its scope. */
  about?: ReactNode;
  history?: ReactNode;
} & Partial<Record<(typeof COLUMNS)[number][0], SyncFigure>>;

/** An instant as a ledger figure: how long ago, exact on hover. */
export function instantFigure(
  at: string | null | undefined,
  now: number | undefined,
  detail?: string,
): SyncFigure {
  if (!at) return { value: "Not yet" };
  return {
    value:
      now === undefined
        ? formatInstant(at, "monthDayTime")
        : formatCompactRelative(at, now),
    detail,
    title: formatInstant(at, "timestampExact"),
  };
}

export const isStalledSince = (at: string | null | undefined, now: number) =>
  Boolean(at) && now - Date.parse(at!) > STALLED_AFTER_MS;

const LEDGER_GRID =
  "@xl/sync:grid @xl/sync:grid-cols-[1.2fr_0.8fr_1.1fr_1fr_1.3fr] @xl/sync:gap-x-3";

/** A history strip under its job: the caption, then the plot. */
function JobHistory({
  caption,
  detail,
  children,
}: {
  caption: string;
  detail?: ReactNode;
  children: ReactNode;
}) {
  return (
    <div className={LEDGER_GRID}>
      <div className="flex flex-wrap gap-x-2 text-xs text-muted-foreground @xl/sync:block">
        <p>{caption}</p>
        {detail ? <p>{detail}</p> : null}
      </div>
      <div className="min-w-0 @xl/sync:col-span-4">{children}</div>
    </div>
  );
}

/** Daily work as slim bars; hidden until there are two days to compare. */
export function SyncDayStrip({
  caption,
  days,
  unit,
}: {
  caption: string;
  days: readonly SyncActivityDay[];
  unit: string;
}) {
  if (days.length < 2) return null;
  const total = days.reduce((sum, day) => sum + day.count, 0);
  return (
    <JobHistory caption={caption} detail={`Last ${days.length} days`}>
      <EChartSparkBars
        values={days.map((day) => day.count)}
        periods={days.map((day) => day.day)}
        label={`${caption}, last ${days.length} days, ${formatCount(total)} in total`}
        describe={(index) => {
          const day = days[index];
          return day
            ? `${formatCalendarDay(day.day, "monthDay")}: ${formatCount(day.count)} ${unit}`
            : "";
        }}
        width="100%"
        height={28}
        partialLast
        color="var(--brand-work-running)"
      />
    </JobHistory>
  );
}

/** Pages the Run read in the trailing hour, from its five-minute buckets. */
export const pagesInLastHour = (
  activity: readonly SyncActivityBucket[],
  now: number,
) =>
  activity.reduce(
    (sum, bucket) =>
      Date.parse(bucket.at) + SYNC_ACTIVITY_BUCKET_MS > now - HOUR_MS
        ? sum + bucket.pages
        : sum,
    0,
  );

/**
 * The Run's records as a running total. Each bucket opens at the previous
 * total, so a stretch without pages draws flat instead of sloping across it.
 */
export function cumulativeRecords(
  activity: readonly SyncActivityBucket[],
  now: number,
) {
  const points: { time: number; value: number }[] = [];
  let total = 0;
  let gap: { from: number; ms: number } | null = null;
  let previousEnd: number | null = null;
  const push = (ms: number, value: number) => {
    const time = Math.min(ms, now) / 1_000;
    const last = points.at(-1);
    if (last && last.time >= time) last.value = value;
    else points.push({ time, value });
  };
  const noteGap = (until: number) => {
    if (previousEnd === null) return;
    const ms = until - previousEnd;
    if (ms > (gap?.ms ?? 0)) gap = { from: previousEnd, ms };
  };
  for (const bucket of activity) {
    const start = Date.parse(bucket.at);
    noteGap(start);
    push(start, total);
    total += bucket.records;
    previousEnd = start + SYNC_ACTIVITY_BUCKET_MS;
    push(previousEnd, total);
  }
  noteGap(now);
  push(now, total);
  return { points, total, gap: gap as { from: number; ms: number } | null };
}

/** The live line of a running backfill, with its longest pause in words. */
export function SyncLiveLine({
  activity,
  now,
  label,
}: {
  activity: readonly SyncActivityBucket[];
  now: number;
  label: string;
}) {
  const { points, total, gap } = useMemo(
    () => cumulativeRecords(activity, now),
    [activity, now],
  );
  const first = points[0];
  if (!first || activity.length === 0)
    return (
      <JobHistory caption={label}>
        <p className="text-xs text-muted-foreground">
          The line starts with the next page this Run reads.
        </p>
      </JobHistory>
    );
  const since = new Date(first.time * 1_000).toISOString();
  const spanSecs = Math.max(600, now / 1_000 - first.time);
  const longGap = gap && gap.ms >= HOUR_MS ? gap : null;
  return (
    <JobHistory
      caption={label}
      detail={
        <>
          Since {formatInstant(since, "monthDayTime")}
          {longGap ? (
            <span
              className={cn(
                "block",
                longGap.ms > STALLED_AFTER_MS && "font-medium text-warning-ink",
              )}
            >
              Longest pause {formatDuration(longGap.ms)}, from{" "}
              {formatInstant(
                new Date(longGap.from).toISOString(),
                "monthDayTime",
              )}
            </span>
          ) : null}
        </>
      }
    >
      <LivelineCard
        data={points}
        value={total}
        window={spanSecs}
        height={96}
        color="var(--brand-work-running)"
        ariaLabel={label}
        formatValue={formatCount}
        formatTime={(time) =>
          formatInstant(
            new Date(time * 1_000).toISOString(),
            spanSecs > 86_400 ? "monthDay" : "clock",
          )
        }
      />
    </JobHistory>
  );
}

function JobRow({ job }: { job: SyncJob }) {
  const { state } = job;
  const attention =
    state.stalled || state.stage === "needs_you" || state.stage === "stuck";
  return (
    <section
      aria-label={job.name}
      className={cn(
        "space-y-2 border-t border-border/70 px-3 py-2",
        attention && "bg-warning-surface",
      )}
    >
      <div className={cn("space-y-2 @xl/sync:space-y-0", LEDGER_GRID)}>
        <div className="flex min-w-0 flex-wrap items-center gap-x-3 @xl/sync:block">
          <h4 className="text-sm font-medium">{job.name}</h4>
          <StateBadge
            option={{ label: state.label, stage: state.stage }}
            phase={
              state.stage === "done" || state.stage === "ended"
                ? "finished"
                : state.stage === "needs_you"
                  ? "needs"
                  : "active"
            }
            stalled={state.stalled}
          />
          {state.reason ? (
            <p className="text-xs text-muted-foreground tabular-nums">
              {state.reason}
            </p>
          ) : null}
        </div>
        <dl className="grid grid-cols-2 gap-x-3 gap-y-2 @xl/sync:contents">
          {COLUMNS.map(([key, heading], index) => {
            const figure = job[key];
            if (!figure) return null;
            return (
              <div
                key={key}
                title={figure.title}
                className={cn(
                  "min-w-0",
                  [
                    "@xl/sync:col-start-2",
                    "@xl/sync:col-start-3",
                    "@xl/sync:col-start-4",
                    "@xl/sync:col-start-5",
                  ][index],
                )}
              >
                <dt className="text-xs text-muted-foreground @xl/sync:sr-only">
                  {heading}
                </dt>
                <dd
                  className={cn(
                    "text-sm break-words tabular-nums",
                    figure.tone === "warning" && "font-medium text-warning-ink",
                    figure.tone === "destructive" &&
                      "font-medium text-destructive",
                  )}
                >
                  {figure.value}
                </dd>
                {figure.detail ? (
                  <dd className="text-xs text-muted-foreground tabular-nums">
                    {figure.detail}
                  </dd>
                ) : null}
              </div>
            );
          })}
        </dl>
      </div>
      {job.about ? (
        <div className="text-xs text-muted-foreground">{job.about}</div>
      ) : null}
      {job.history}
    </section>
  );
}

/**
 * One household data source (Shop, Parcel, Gmail) as a compact ledger: a row
 * per job with its own state, the same four figures in the same columns, and
 * its history underneath. Narrow containers relabel the figures two by two.
 */
export function SourceSyncCard({
  name,
  jobs,
  actions,
  sourcesLinkLabel,
  sourcesView,
  sourcesSource,
}: {
  name: string;
  jobs: readonly SyncJob[];
  actions?: ReactNode;
  sourcesLinkLabel: string;
  sourcesView?: SourcesView;
  sourcesSource?: SourceId;
}) {
  const search = {
    ...(sourcesView ? { view: sourcesView } : {}),
    ...(sourcesSource ? { source: sourcesSource } : {}),
  };
  return (
    <section
      aria-label={`${name} sync`}
      className="@container/sync overflow-hidden rounded-sheet border border-border/70 bg-well/30"
    >
      <div
        aria-hidden
        className={cn(
          "hidden px-3 py-1 text-xs text-muted-foreground",
          LEDGER_GRID,
        )}
      >
        <span>Job</span>
        {COLUMNS.map(([key, heading]) => (
          <span key={key}>{jobs.some((job) => job[key]) ? heading : null}</span>
        ))}
      </div>
      <div className="[&>section:first-child]:border-t-0 @xl/sync:[&>section:first-child]:border-t">
        {jobs.map((job) => (
          <JobRow key={job.name} job={job} />
        ))}
      </div>
      <Row
        align="center"
        gap="sm"
        wrap
        className="border-t border-border/70 px-3 py-2"
      >
        {actions}
        <Link
          to="/system/sources"
          search={search}
          className="ml-auto text-xs text-muted-foreground underline-offset-2 hover:text-foreground hover:underline"
        >
          {sourcesLinkLabel}
        </Link>
      </Row>
    </section>
  );
}
