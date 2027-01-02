import type { EntityPhase } from "@cubby/schemas/entity-definitions/definition-constants";
import type { RecordStage as KernelStage } from "@cubby/schemas/field-provenance";
import { runStatus } from "@cubby/schemas/run-fields";
import type {
  ScheduledJob,
  ScheduledJobCadence,
  ScheduledJobOutcome,
  ScheduledJobs,
} from "@cubby/schemas/scheduled-jobs";
import { useQuery } from "@tanstack/react-query";
import { useMemo } from "react";
import type { z } from "zod";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { useActionMutation } from "~/entity/hooks/use-action-mutation";
import RTable from "~/entity/table/table";
import { machinery } from "~/integrations/tanstack-query/generated/domains/machinery.gen";
import { formatCompactRelative, formatInstant } from "~/lib/date-format";
import { formatDuration } from "~/lib/format-duration";
import { useDisplayNow } from "~/lib/hooks/use-display-now";
import {
  DAYTIME_SYNC_PACE,
  EVERY_FIFTEEN_MINUTES_PACE,
} from "~/lib/household-schedule";
import { formatCount } from "~/lib/number-format";
import { InlineSparkCell } from "~/ui/data-ink/inline-spark-cell";
import {
  createCubbyColumnCollection,
  createCubbyColumnHelper,
} from "~/ui/data-ink/table/table-features";
import { attachCubbyColumnMeta } from "~/ui/data-ink/table/table-meta";
import {
  type LocalGroupOption,
  useLocalGrouping,
} from "~/ui/data-ink/table/use-local-grouping";
import { useLocalTable } from "~/ui/data-ink/table/use-local-table";
import { registerAttributeIcons } from "~/ui/domain/attribute-icon";
import { KeyNumbers } from "~/ui/domain/key-numbers";
import { RecordPillHost } from "~/ui/domain/record-pill";
import { StateBadge } from "~/ui/domain/state-badge";
import { HealthIcon } from "~/ui/icons/health.gen";
import { NightModeIcon } from "~/ui/icons/night-mode.gen";
import { ScheduledIcon } from "~/ui/icons/scheduled.gen";
import { Badge } from "~/ui/primitives/badge";
import { Button } from "~/ui/primitives/button";
import { QueryError } from "~/ui/primitives/error-display";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "~/ui/primitives/popover";
import { Skeleton } from "~/ui/primitives/skeleton";
import { Section } from "~/ui/surfaces/section";
import { Stack } from "~/ui/surfaces/stack";

// Grouping glyphs outside the eager core and entity sets.
registerAttributeIcons({
  scheduled: ScheduledIcon,
  nightMode: NightModeIcon,
  health: HealthIcon,
});

const scheduledJobsQueryOptions = () =>
  machinery.scheduledJobs.queryOptions({});

/** Re-read while a job runs so its progress moves; idle schedules never poll. */
const RUNNING_REFRESH_MS = 15_000;

const CADENCE_ORDER: readonly ScheduledJobCadence[] = [
  "every_fifteen_minutes",
  "every_two_hours",
  "twice_daily",
  "daily_upkeep",
  "weekly_upkeep",
  "event_driven",
];

const CADENCE_TITLE = {
  every_fifteen_minutes: EVERY_FIFTEEN_MINUTES_PACE,
  every_two_hours: DAYTIME_SYNC_PACE,
  twice_daily: "Twice daily",
  daily_upkeep: "Daily upkeep",
  weekly_upkeep: "Weekly upkeep",
  event_driven: "Event-driven",
} as const satisfies Record<ScheduledJobCadence, string>;

const OUTCOME_STATE = {
  done: { option: { label: "Done", stage: "done" }, phase: "finished" },
  running: { option: { label: "Running", stage: "working" }, phase: "active" },
  waiting: { option: { label: "Waiting", stage: "waiting" }, phase: "active" },
  cancelled: {
    option: { label: "Cancelled", stage: "ended" },
    phase: "finished",
  },
  failed: { option: { label: "Failed", stage: "stuck" }, phase: "active" },
  never: { option: { label: "Not run", stage: "ended" }, phase: "finished" },
  unobserved: {
    option: { label: "No observed history", stage: "ended" },
    phase: "finished",
  },
} as const satisfies Record<
  ScheduledJobOutcome,
  {
    option: { label: string; stage: KernelStage };
    phase: "active" | "finished";
  }
>;

const JOB_GROUP_OPTIONS: readonly LocalGroupOption<ScheduledJob>[] = [
  {
    key: "cadence",
    label: "Cadence",
    icon: "scheduled",
    value: (job) => job.cadence,
    groupLabel: (_value, job) => CADENCE_TITLE[job.cadence],
    order: CADENCE_ORDER,
  },
  {
    key: "gate",
    label: "Gate",
    icon: "nightMode",
    value: (job) => (job.quietHoursGated ? "quiet_hours" : "ungated"),
    groupLabel: (_value, job) =>
      job.quietHoursGated ? "Quiet hours" : "Ungated",
    order: ["quiet_hours", "ungated"],
  },
  {
    key: "outcome",
    label: "Outcome",
    icon: "health",
    value: (job) => job.outcome,
    groupLabel: (_value, job) => OUTCOME_STATE[job.outcome].option.label,
    order: [
      "failed",
      "running",
      "waiting",
      "done",
      "cancelled",
      "never",
      "unobserved",
    ],
  },
];

const MAINTENANCE_STATUS_STATE = {
  running: { option: { label: "Running", stage: "working" }, phase: "active" },
  paused: { option: { label: "Paused", stage: "waiting" }, phase: "active" },
  paused_auth: {
    option: { label: "Agent authorization needed", stage: "needs_you" },
    phase: "needs",
  },
  paused_offline: {
    option: { label: "Paused offline", stage: "waiting" },
    phase: "active",
  },
  needs_review: {
    option: { label: "Needs review", stage: "needs_you" },
    phase: "needs",
  },
  completed: {
    option: { label: "Completed", stage: "done" },
    phase: "finished",
  },
  cancelled: {
    option: { label: "Cancelled", stage: "ended" },
    phase: "finished",
  },
  failed: { option: { label: "Failed", stage: "stuck" }, phase: "needs" },
  dispatch_failed: {
    option: { label: "Dispatch failed", stage: "stuck" },
    phase: "needs",
  },
} as const satisfies Record<
  z.infer<typeof runStatus>,
  {
    option: { label: string; stage: KernelStage };
    phase: EntityPhase;
  }
>;

function MaintenanceStatus({ status }: { status: string }) {
  const parsed = runStatus.safeParse(status);
  if (!parsed.success)
    return <span className="text-muted-foreground">{status}</span>;
  const state = MAINTENANCE_STATUS_STATE[parsed.data];
  return <StateBadge option={state.option} phase={state.phase} />;
}

function at(iso: string | null, now: number | undefined) {
  if (!iso) return <span className="text-muted-foreground">—</span>;
  return (
    <span title={formatInstant(iso, "dateShortTime")}>
      {now === undefined
        ? formatInstant(iso, "clock")
        : formatCompactRelative(iso, now)}
    </span>
  );
}

function lastRun(job: ScheduledJob) {
  return job.lastDoneAt ?? job.lastStartedAt;
}

/** The schedule, plus its offset inside the staggered morning wave. */
function Cadence({ job }: { job: ScheduledJob }) {
  if (job.staggerMinutes <= 0) return job.schedule;
  return (
    <span className="inline-flex items-center gap-1.5">
      {job.schedule}
      <Badge
        variant="secondary"
        size="sm"
        className="font-mono tabular-nums"
        title={`Starts ${job.staggerMinutes} minutes into its wave so starts don't stack on one database wake`}
      >
        +{job.staggerMinutes} min
      </Badge>
    </span>
  );
}

/** A running sweep's live position: phase, pages, processed, detail. */
function JobProgress({
  progress,
}: {
  progress: NonNullable<ScheduledJob["progress"]>;
}) {
  const parts = [
    progress.phase,
    progress.pages === null
      ? null
      : `${formatCount(progress.pages)} ${progress.pages === 1 ? "page" : "pages"}`,
    progress.processed === null
      ? null
      : `${formatCount(progress.processed)} processed`,
    progress.detail,
  ].filter((part): part is string => Boolean(part));
  if (!parts.length) return null;
  return (
    <span className="block font-mono text-xs text-muted-foreground tabular-nums">
      {parts.join(" · ")}
    </span>
  );
}

const jobHelper = createCubbyColumnHelper<ScheduledJob>();
const jobRowId = (job: ScheduledJob) => job.key;

const jobSearch = {
  text: (job: ScheduledJob) =>
    `${job.label} ${job.description} ${job.schedule} ${CADENCE_TITLE[job.cadence]} ${job.outcome}`,
  placeholder: "Filter jobs…",
};

/** Schedule summary strip: quiet hours, last mail check, next tick, maintenance run. */
function ScheduleSummary({
  data,
  now,
}: {
  data: ScheduledJobs;
  now: number | undefined;
}) {
  const hour = (value: number) => `${String(value).padStart(2, "0")}:00`;
  return (
    <KeyNumbers
      layout="strip"
      label="Schedule status"
      items={[
        {
          id: "quiet-hours",
          label: "Quiet hours",
          value: data.quietHours.active
            ? "Paused"
            : `${hour(data.quietHours.startHour)}–${hour(data.quietHours.endHour)}`,
          tone: data.quietHours.active ? "warning" : undefined,
          context: data.quietHours.active
            ? `Until ${formatInstant(data.quietHours.endsAt ?? data.nextTickAt, "clock")} PT`
            : "Pacific · live reads active",
        },
        {
          id: "last-mail-check",
          label: "Last mail check",
          value: data.lastMailCheck
            ? now === undefined
              ? formatInstant(data.lastMailCheck, "clock")
              : formatCompactRelative(data.lastMailCheck, now)
            : data.schedulerAvailable && data.runsAvailable
              ? "None"
              : "Unavailable",
          context: data.lastMailCheck
            ? `${formatInstant(data.lastMailCheck, "dateShortTime")} PT`
            : data.schedulerAvailable
              ? data.runsAvailable
                ? "No recorded check"
                : "Run history unavailable overnight"
              : "Scheduler status unavailable",
        },
        {
          id: "next-tick",
          label: "Expected mail slot",
          value:
            now === undefined
              ? formatInstant(data.nextTickAt, "clock")
              : formatCompactRelative(data.nextTickAt, now),
          context: `${formatInstant(data.nextTickAt, "dateShortTime")} PT`,
        },
        {
          id: "maintenance",
          label: "Maintenance",
          value: data.maintenance ? (
            <RecordPillHost host="prose">
              <EntityRefLink entity="run" id={data.maintenance.runId} />
            </RecordPillHost>
          ) : data.runsAvailable ? (
            "Not run"
          ) : (
            "Unavailable"
          ),
          context: data.maintenance ? (
            <MaintenanceStatus status={data.maintenance.status} />
          ) : data.runsAvailable ? (
            "No retained run"
          ) : (
            "Run history unavailable overnight"
          ),
        },
      ]}
    />
  );
}

function JobHistory({ job }: { job: ScheduledJob }) {
  const history = job.history;
  if (!history) return <span className="text-muted-foreground">—</span>;
  const basis = history.basis === "scheduler" ? "Triggers" : "Runs";
  const labels = history.samples.map((_, index) => String(index + 1));
  const summary = `${formatCount(history.failed)}/${formatCount(history.settled)}`;
  return (
    <span
      className="block w-full min-w-0"
      title={`${basis} · ${formatCount(history.failed)} of ${formatCount(history.settled)} failed`}
    >
      <InlineSparkCell
        sparkWidth={56}
        values={history.samples.map((sample) =>
          sample.outcome === "failed" ? -1 : 1,
        )}
        periods={labels}
        polarity="cashflow"
        label={`${job.label} · ${basis.toLowerCase()} outcomes, oldest first`}
        describe={(index) => {
          const sample = history.samples[index];
          return sample
            ? `#${index + 1} · ${sample.outcome} · ${sample.durationMs === null ? "Duration unavailable" : formatDuration(sample.durationMs)}`
            : "";
        }}
        value={summary}
        valueClassName={
          history.failed > 0 ? "text-warning-ink" : "text-muted-foreground"
        }
      />
    </span>
  );
}

function ScheduledJobsTable({
  data,
  now,
  onRun,
  pendingJobKey,
}: {
  data: ScheduledJobs;
  now: number | undefined;
  onRun: (input: { jobKey: string }) => void;
  pendingJobKey: string | null;
}) {
  const orderedJobs = useMemo(
    () => data.jobs.toSorted((a, b) => a.label.localeCompare(b.label)),
    [data.jobs],
  );

  const columns = useMemo(
    () =>
      createCubbyColumnCollection<ScheduledJob>((add) => {
        add(
          jobHelper.accessor("label", {
            id: "job",
            header: "Job",
            size: 220,
            meta: attachCubbyColumnMeta<ScheduledJob>({
              entityColumnRole: "identity",
            }),
            cell: ({ row }) => (
              <span title={row.original.description} className="font-medium">
                {row.original.label}
              </span>
            ),
          }),
        );
        add(
          jobHelper.accessor("schedule", {
            id: "schedule",
            header: "Cadence",
            size: 220,
            minSize: 210,
            meta: attachCubbyColumnMeta<ScheduledJob>({ prose: true }),
            cell: ({ row }) => (
              <span className="text-muted-foreground">
                <Cadence job={row.original} />
              </span>
            ),
          }),
        );
        add(
          jobHelper.accessor("quietHoursGated", {
            id: "gate",
            header: "Gate",
            size: 110,
            meta: attachCubbyColumnMeta<ScheduledJob>({ valueKind: "enum" }),
            cell: ({ row }) => (
              <span className="text-muted-foreground">
                {row.original.quietHoursGated ? "Quiet hours" : "—"}
              </span>
            ),
          }),
        );
        add(
          jobHelper.accessor((job) => lastRun(job) ?? "", {
            id: "last",
            header: "Last run",
            size: 110,
            sortDescFirst: true,
            meta: attachCubbyColumnMeta<ScheduledJob>({ numeric: true }),
            cell: ({ row }) => at(lastRun(row.original), now),
          }),
        );
        add(
          jobHelper.accessor((job) => job.lastDurationMs ?? -1, {
            id: "duration",
            header: "Duration",
            size: 100,
            sortDescFirst: true,
            meta: attachCubbyColumnMeta<ScheduledJob>({ numeric: true }),
            cell: ({ row }) => {
              const job = row.original;
              return job.lastDurationMs === null ? (
                <span className="text-muted-foreground">—</span>
              ) : (
                <span
                  title={
                    job.durationHistoryMs.length > 1
                      ? `Recent: ${job.durationHistoryMs.map(formatDuration).join(", ")}`
                      : undefined
                  }
                >
                  {formatDuration(job.lastDurationMs)}
                </span>
              );
            },
          }),
        );
        add(
          jobHelper.accessor("outcome", {
            id: "outcome",
            header: "Outcome",
            size: 170,
            meta: attachCubbyColumnMeta<ScheduledJob>({ widthKind: "state" }),
            cell: ({ row }) => {
              const job = row.original;
              const state = OUTCOME_STATE[job.outcome];
              return (
                <div className="flex flex-col items-start gap-1">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <StateBadge
                      option={state.option}
                      phase={state.phase}
                      reason={
                        job.outcome === "waiting"
                          ? job.waitCause
                          : job.outcome === "failed" && job.attempts
                            ? `${job.attempts} attempts`
                            : null
                      }
                    />
                    {job.lastError ? (
                      <Popover>
                        <PopoverTrigger
                          render={
                            <Button
                              type="button"
                              variant="ghost"
                              size="xs"
                              className="text-destructive"
                              aria-label={`View error for ${job.label}`}
                            />
                          }
                        >
                          Details
                        </PopoverTrigger>
                        <PopoverContent className="w-80 text-xs">
                          <p className="font-medium text-destructive">
                            Last error
                          </p>
                          <p className="font-mono break-words whitespace-pre-wrap text-foreground">
                            {job.lastError}
                          </p>
                        </PopoverContent>
                      </Popover>
                    ) : null}
                  </div>
                  {job.progress ? (
                    <JobProgress progress={job.progress} />
                  ) : null}
                </div>
              );
            },
          }),
        );
        add(
          jobHelper.accessor((job) => job.nextRunAt ?? "", {
            id: "next",
            header: "Expected slot",
            size: 110,
            meta: attachCubbyColumnMeta<ScheduledJob>({ numeric: true }),
            cell: ({ row }) => at(row.original.nextRunAt, now),
          }),
        );
        add(
          jobHelper.display({
            id: "history",
            header: "Recent outcomes",
            size: 155,
            meta: attachCubbyColumnMeta<ScheduledJob>({ numeric: true }),
            cell: ({ row }) => <JobHistory job={row.original} />,
          }),
        );
        add(
          jobHelper.display({
            id: "action",
            header: () => <span className="sr-only">Action</span>,
            size: 100,
            meta: attachCubbyColumnMeta<ScheduledJob>({
              entityColumnRole: "action",
            }),
            cell: ({ row }) => {
              const job = row.original;
              return job.canRunNow ? (
                <div className="flex justify-end">
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={
                      pendingJobKey !== null || job.outcome === "running"
                    }
                    aria-label={`Run ${job.label} now`}
                    onClick={() => onRun({ jobKey: job.key })}
                  >
                    {pendingJobKey === job.key ? "Starting…" : "Run now"}
                  </Button>
                </div>
              ) : null;
            },
          }),
        );
      }),
    [now, onRun, pendingJobKey],
  );

  const table = useLocalTable({
    rows: orderedJobs,
    columns,
    getRowId: jobRowId,
    search: jobSearch,
  });

  const grouping = useLocalGrouping({
    table,
    getRowId: jobRowId,
    options: JOB_GROUP_OPTIONS,
    defaultGroupBy: "cadence",
  });

  return (
    <Stack gap="md">
      <ScheduleSummary data={data} now={now} />
      <RTable
        table={table}
        embedded
        groupConfig={grouping.groupConfig}
        additionalToolbarContent={grouping.control}
        ariaLabel="Scheduled & recurring jobs"
        withoutImages="Scheduled jobs are background routines, not household records."
      />
    </Stack>
  );
}

/** Every scheduled and recurring job, by cadence, with its last run and next start in Pacific time. */
export function ScheduledJobsSection() {
  const read = useQuery({
    ...scheduledJobsQueryOptions(),
    refetchInterval: (query) =>
      query.state.data?.jobs.some((job) => job.outcome === "running")
        ? RUNNING_REFRESH_MS
        : false,
  });
  const run = useActionMutation({
    mutationFn: () => machinery.runScheduledJobNow.mutationOptions(),
    success: (result: { started: boolean; reason?: string }) =>
      result.started
        ? "Job queued"
        : result.reason === "already_running"
          ? "Job is already running"
          : "Job could not start",
    onSuccess: async () => {
      await read.refetch();
    },
    error: "Couldn't start the job",
  });
  const pendingJobKey = run.isPending ? (run.variables?.jobKey ?? null) : null;
  const now = useDisplayNow();
  const data = read.data;
  return (
    <Section
      headingAs="h2"
      title="Scheduled & recurring jobs"
      count={data ? data.jobs.length : undefined}
    >
      {read.isError ? <QueryError query={read} title="scheduled jobs" /> : null}
      {data && (read.isError || !data.schedulerAvailable) ? (
        <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
          {read.isError
            ? `Observed ${formatInstant(data.observedAt, "timestampExact")}`
            : "Scheduler status unavailable"}
          {!read.isError ? (
            <Button
              size="xs"
              variant="outline"
              disabled={read.isFetching}
              onClick={() => void read.refetch()}
            >
              Retry scheduler status
            </Button>
          ) : null}
        </div>
      ) : null}
      {read.isPending ? (
        <Stack gap="xs" aria-busy="true" aria-label="Loading scheduled jobs">
          <Skeleton className="h-5.5 w-full" />
          <Skeleton className="h-5.5 w-full" />
          <Skeleton className="h-5.5 w-2/3" />
        </Stack>
      ) : data ? (
        <ScheduledJobsTable
          data={data}
          now={now}
          pendingJobKey={pendingJobKey}
          onRun={run.mutate}
        />
      ) : null}
    </Section>
  );
}
