import type { EntityPhase } from "@cubby/schemas/entity-definitions/definition";
import type { RecordStage as KernelStage } from "@cubby/schemas/field-provenance";
import type { ListGroupSummary } from "@cubby/schemas/pagination";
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
import { formatCount } from "~/lib/number-format";
import {
  createCubbyColumnCollection,
  createCubbyColumnHelper,
} from "~/ui/data-ink/table/table-features";
import { attachCubbyColumnMeta } from "~/ui/data-ink/table/table-meta";
import type { GroupConfig } from "~/ui/data-ink/table/use-grouped-list";
import { useLocalTable } from "~/ui/data-ink/table/use-local-table";
import { KeyNumbers } from "~/ui/domain/key-numbers";
import { RecordPillHost } from "~/ui/domain/record-pill";
import { StateBadge } from "~/ui/domain/state-badge";
import { Badge } from "~/ui/primitives/badge";
import { Button } from "~/ui/primitives/button";
import { ErrorDisplay } from "~/ui/primitives/error-display";
import { Skeleton } from "~/ui/primitives/skeleton";
import { Section } from "~/ui/surfaces/section";
import { Stack } from "~/ui/surfaces/stack";

export const scheduledJobsQueryOptions = () =>
  machinery.scheduledJobs.queryOptions({});

/** Re-read while a job runs so its progress moves; idle schedules never poll. */
const RUNNING_REFRESH_MS = 15_000;

const CADENCE_ORDER: readonly ScheduledJobCadence[] = [
  "hourly",
  "twice_daily",
  "daily_upkeep",
  "event_driven",
];

const CADENCE_INDEX = new Map<ScheduledJobCadence, number>(
  CADENCE_ORDER.map((cadence, index) => [cadence, index]),
);

const CADENCE_TITLE = {
  hourly: "Hourly",
  twice_daily: "Twice daily",
  daily_upkeep: "Daily upkeep",
  event_driven: "Event-driven",
} as const satisfies Record<ScheduledJobCadence, string>;

const CADENCE_CHOICE: GroupConfig["choice"] = {
  key: "cadence",
  listed: true,
  multiple: false,
  dateKind: null,
  buckets: [],
  label: "Cadence",
  noValueLabel: "Other",
  reason: null,
  value: { kind: "derived", options: null },
  filter: null,
  levels: 0,
  levelReason: "Cadence is a flat schedule section.",
};

const OUTCOME_STATE = {
  done: { option: { label: "Done", stage: "done" }, phase: "finished" },
  running: { option: { label: "Running", stage: "working" }, phase: "active" },
  waiting: { option: { label: "Waiting", stage: "waiting" }, phase: "active" },
  failed: { option: { label: "Failed", stage: "stuck" }, phase: "active" },
  never: { option: { label: "Not run", stage: "ended" }, phase: "finished" },
  unobserved: {
    option: { label: "On demand", stage: "ended" },
    phase: "finished",
  },
} as const satisfies Record<
  ScheduledJobOutcome,
  {
    option: { label: string; stage: KernelStage };
    phase: "active" | "finished";
  }
>;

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

/** The schedule, plus its offset inside the staggered 07:00 PT wave. */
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
            : "None",
          context: data.lastMailCheck
            ? `${formatInstant(data.lastMailCheck, "dateShortTime")} PT`
            : "Never recorded",
        },
        {
          id: "next-tick",
          label: "Next tick",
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
          ) : (
            "Not run"
          ),
          context: data.maintenance ? (
            <MaintenanceStatus status={data.maintenance.status} />
          ) : (
            "No retained run"
          ),
        },
      ]}
    />
  );
}

/** One aligned, cadence-grouped RTable for every scheduled and recurring job. */
function ScheduledJobsTable({
  data,
  now,
  onRun,
  pendingJobKey,
}: {
  data: ScheduledJobs;
  now: number | undefined;
  onRun: (jobKey: string) => void;
  pendingJobKey: string | null;
}) {
  const orderedJobs = useMemo(
    () =>
      data.jobs.toSorted(
        (a, b) =>
          (CADENCE_INDEX.get(a.cadence) ?? 99) -
            (CADENCE_INDEX.get(b.cadence) ?? 99) ||
          a.label.localeCompare(b.label),
      ),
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
            size: 190,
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
            cell: ({ row }) => {
              const job = row.original;
              const state = OUTCOME_STATE[job.outcome];
              return (
                <span title={job.lastError ?? undefined}>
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
                  {job.progress ? (
                    <JobProgress progress={job.progress} />
                  ) : null}
                </span>
              );
            },
          }),
        );
        add(
          jobHelper.accessor((job) => job.nextRunAt ?? "", {
            id: "next",
            header: "Next run",
            size: 110,
            meta: attachCubbyColumnMeta<ScheduledJob>({ numeric: true }),
            cell: ({ row }) => at(row.original.nextRunAt, now),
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
                    onClick={() => onRun(job.key)}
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
    getRowId: (job) => job.key,
    search: jobSearch,
  });

  // Group when using the default order (no active column sort); sorting flattens cleanly.
  const sorting = table.state.sorting;
  const visibleRows = table.getRowModel().rows.map((row) => row.original);
  const groupConfig = useMemo<GroupConfig | undefined>(() => {
    if (sorting.length > 0 || visibleRows.length === 0) return undefined;
    const groups: ListGroupSummary[] = [];
    for (const job of visibleRows) {
      const label = CADENCE_TITLE[job.cadence];
      const last = groups.at(-1);
      if (last?.label === label) last.count += 1;
      else
        groups.push({
          key: JSON.stringify([job.cadence]),
          path: [job.cadence],
          label,
          count: 1,
          parentCount: visibleRows.length,
          fraction: null,
          overlapping: false,
        });
    }
    return {
      choice: CADENCE_CHOICE,
      groups,
      memberships: visibleRows.map((job) => ({
        id: job.key,
        path: [job.cadence],
      })),
    };
  }, [sorting.length, visibleRows]);

  return (
    <Stack gap="md">
      <ScheduleSummary data={data} now={now} />
      <RTable
        table={table}
        embedded
        groupConfig={groupConfig}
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
  // The Queue view refetches on mount, so the started work shows there too.
  const run = useActionMutation({
    mutationFn: () => machinery.runScheduledJobNow.mutationOptions(),
    success: (result: { started: boolean; reason?: string }) =>
      result.started
        ? "Job started"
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
      {read.isError ? (
        <ErrorDisplay
          title="scheduled jobs"
          error={read.error}
          onRetry={() => void read.refetch()}
        />
      ) : !data ? (
        <Stack gap="xs" aria-busy="true" aria-label="Loading scheduled jobs">
          <Skeleton className="h-5.5 w-full" />
          <Skeleton className="h-5.5 w-full" />
          <Skeleton className="h-5.5 w-2/3" />
        </Stack>
      ) : (
        <ScheduledJobsTable
          data={data}
          now={now}
          pendingJobKey={pendingJobKey}
          onRun={(jobKey) => run.mutate({ jobKey })}
        />
      )}
    </Section>
  );
}
