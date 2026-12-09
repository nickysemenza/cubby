import type { EntityPhase } from "@cubby/schemas/entity-definitions/definition";
import type { RecordStage as KernelStage } from "@cubby/schemas/field-provenance";
import { runStatus } from "@cubby/schemas/run-fields";
import type {
  ScheduledJob,
  ScheduledJobCadence,
  ScheduledJobOutcome,
  ScheduledJobs,
} from "@cubby/schemas/scheduled-jobs";
import { useQuery } from "@tanstack/react-query";
import type { z } from "zod";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { useActionMutation } from "~/entity/hooks/use-action-mutation";
import { machinery } from "~/integrations/tanstack-query/generated/domains/machinery.gen";
import { formatCompactRelative, formatInstant } from "~/lib/date-format";
import { formatDuration } from "~/lib/format-duration";
import { useDisplayNow } from "~/lib/hooks/use-display-now";
import { formatCount } from "~/lib/number-format";
import { StaticTable } from "~/ui/data-ink/table/static-table";
import { Facts } from "~/ui/domain/facts";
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

const CADENCE_TITLE = {
  hourly: "Hourly",
  twice_daily: "Twice daily",
  daily_upkeep: "Daily upkeep",
  event_driven: "Event-driven",
} as const satisfies Record<ScheduledJobCadence, string>;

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

const MONO = "font-mono tabular-nums whitespace-nowrap";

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

function JobTable({
  jobs,
  now,
  onRun,
  pendingJobKey,
}: {
  jobs: readonly ScheduledJob[];
  now: number | undefined;
  onRun: (jobKey: string) => void;
  pendingJobKey: string | null;
}) {
  const showActions = jobs.some((job) => job.canRunNow);
  return (
    <StaticTable
      rows={jobs}
      rowKey={(job) => job.key}
      className="min-w-3xl"
      columns={[
        {
          id: "job",
          header: "Job",
          rowHeader: true,
          cell: (job) => (
            <span title={job.description} className="font-medium">
              {job.label}
            </span>
          ),
        },
        {
          id: "schedule",
          header: "Cadence",
          cellClassName: "whitespace-nowrap text-muted-foreground",
          cell: (job) => <Cadence job={job} />,
        },
        {
          id: "gate",
          header: "Gate",
          cellClassName: "whitespace-nowrap text-muted-foreground",
          cell: (job) => (job.quietHoursGated ? "Quiet hours" : "—"),
        },
        {
          id: "last",
          header: "Last run",
          headClassName: "text-right",
          cellClassName: `${MONO} text-right`,
          cell: (job) => at(lastRun(job), now),
        },
        {
          id: "duration",
          header: "Duration",
          headClassName: "text-right",
          cellClassName: `${MONO} text-right`,
          cell: (job) =>
            job.lastDurationMs === null ? (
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
            ),
        },
        {
          id: "outcome",
          header: "Outcome",
          cell: (job) => {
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
                {job.progress ? <JobProgress progress={job.progress} /> : null}
              </span>
            );
          },
        },
        {
          id: "next",
          header: "Next run",
          headClassName: "text-right",
          cellClassName: `${MONO} text-right`,
          cell: (job) => at(job.nextRunAt, now),
        },
        {
          id: "action",
          header: <span className="sr-only">Action</span>,
          hidden: !showActions,
          headClassName: "w-24",
          cellClassName: "text-right",
          cell: (job) =>
            job.canRunNow ? (
              <Button
                variant="outline"
                size="sm"
                disabled={pendingJobKey !== null || job.outcome === "running"}
                aria-label={`Run ${job.label} now`}
                onClick={() => onRun(job.key)}
              >
                {pendingJobKey === job.key ? "Starting…" : "Run now"}
              </Button>
            ) : null,
        },
      ]}
    />
  );
}

/** The schedule's one-line frame: quiet hours, the last acknowledged mail check, the next tick. */
function ScheduleFacts({ data }: { data: ScheduledJobs }) {
  const hour = (value: number) => `${String(value).padStart(2, "0")}:00`;
  return (
    <Facts
      layout="inline"
      facts={[
        {
          label: "Quiet hours",
          value: data.quietHours.active
            ? `On until ${formatInstant(data.quietHours.endsAt ?? data.nextTickAt, "clock")} PT`
            : `${hour(data.quietHours.startHour)}–${hour(data.quietHours.endHour)} PT`,
        },
        {
          label: "Last mail check",
          value: data.lastMailCheck ?? "None recorded",
          className: "font-mono tabular-nums",
        },
        {
          label: "Next tick",
          value: `${formatInstant(data.nextTickAt, "dateShortTime")} PT`,
          className: "font-mono tabular-nums",
        },
        {
          label: "Maintenance",
          value: data.maintenance ? (
            <span className="inline-flex flex-wrap items-center gap-1.5">
              <RecordPillHost host="prose">
                <EntityRefLink entity="run" id={data.maintenance.runId} />
              </RecordPillHost>
              <MaintenanceStatus status={data.maintenance.status} />
            </span>
          ) : (
            "Not run yet"
          ),
        },
      ]}
    />
  );
}

/** The schedule frame, then every job grouped by cadence. */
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
  return (
    <Stack gap="md">
      <ScheduleFacts data={data} />
      {CADENCE_ORDER.map((cadence) => {
        const jobs = data.jobs.filter((job) => job.cadence === cadence);
        return jobs.length ? (
          <Section
            key={cadence}
            headingAs="h3"
            compact
            title={CADENCE_TITLE[cadence]}
            count={jobs.length}
          >
            <JobTable
              jobs={jobs}
              now={now}
              pendingJobKey={pendingJobKey}
              onRun={onRun}
            />
          </Section>
        ) : null;
      })}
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
  // The Background pane refetches on mount, so the started work shows there too.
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
