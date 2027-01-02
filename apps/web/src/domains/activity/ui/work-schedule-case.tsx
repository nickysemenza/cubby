import { runShortcode } from "@cubby/schemas/identifiers";
import { RUN_KINDS, runStatusLabel } from "@cubby/schemas/run-fields";
import type {
  ScheduledJob,
  ScheduledJobs,
} from "@cubby/schemas/scheduled-jobs";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";

import { runPollInterval } from "~/domains/run/ui/run-polling";
import { RunStepTimeline } from "~/domains/run/ui/run-step-timeline";
import { runOverview } from "~/domains/run/ui/run-view-model";
import { WorkEffects } from "~/domains/run/ui/work-definition";
import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { LIKELY_DUPLICATES_CLUSTER_KEY } from "~/entity/machinery/likely-duplicates-model";
import { runDetail } from "~/integrations/tanstack-query/generated/domains/runDetail.gen";
import { formatDuration } from "~/lib/format-duration";
import { formatCount } from "~/lib/number-format";
import { StateBadge } from "~/ui/domain/state-badge";
import { QueryError } from "~/ui/primitives/error-display";
import { LoadingLine } from "~/ui/primitives/loading-line";
import { Disclosure } from "~/ui/surfaces/disclosure";

import { at } from "./work-ledger-model";

export function WorkScheduleHistory({
  job,
  latestRunId,
}: {
  job: ScheduledJob;
  latestRunId?: string;
}) {
  const history = job.history;
  if (!history)
    return (
      <p className="text-sm text-muted-foreground">
        {job.outcome === "unobserved"
          ? "Outcome history unavailable."
          : "No settled outcomes in the available history."}
      </p>
    );

  const scheduler = history.basis === "scheduler";
  return (
    <Disclosure
      summary={scheduler ? "Recent scheduler triggers" : "Recent Run outcomes"}
      meta={`${formatCount(history.failed)} of ${formatCount(history.settled)} failed`}
      keepFolded
    >
      <ol className="grid gap-1.5 border-l border-hairline-soft pl-3 text-sm">
        {history.samples.toReversed().map((sample, index) => (
          <li
            key={sample.runId ?? index}
            className="flex flex-wrap items-center gap-x-2"
          >
            <StateBadge
              option={
                sample.outcome === "failed"
                  ? { label: "Failed", stage: "stuck" }
                  : { label: "Completed", stage: "done" }
              }
              phase={sample.outcome === "failed" ? "needs" : "finished"}
            />
            {sample.at && (
              <time dateTime={sample.at} className="text-muted-foreground">
                {at(sample.at)}
              </time>
            )}
            {sample.durationMs !== null && (
              <span className="text-muted-foreground tabular-nums">
                {formatDuration(sample.durationMs)}
              </span>
            )}
            {sample.runId && sample.runId !== latestRunId && (
              <EntityRefLink
                entity="run"
                id={sample.runId}
                name="Daily maintenance"
                shortLabel="Run receipt"
              />
            )}
          </li>
        ))}
      </ol>
    </Disclosure>
  );
}

function MaintenanceOutcomes({ runId }: { runId: string }) {
  const read = useQuery({
    ...runDetail.steps.queryOptions({ runId: runShortcode.parse(runId) }),
    refetchInterval: ({ state }) => runPollInterval(state.data, 5_000),
  });
  const data = read.data;
  const steps = data
    ? runOverview(data, null, read.dataUpdatedAt, data.input).steps.filter(
        (step) => step.startedAt !== null || step.phase !== "not_started",
      )
    : [];

  return (
    <>
      {read.isError && (
        <QueryError query={read} title="maintenance step outcomes" />
      )}
      {read.isPending && <LoadingLine label="Reading recorded steps…" />}
      {data &&
        (steps.length ? (
          <RunStepTimeline steps={steps} />
        ) : (
          <p className="text-sm text-muted-foreground">
            No step outcomes recorded for this Run.
          </p>
        ))}
    </>
  );
}

function MaintenanceRunStatusBadge({
  status,
}: {
  status: NonNullable<ScheduledJobs["maintenance"]>["status"];
}) {
  const stage =
    status === "failed" || status === "dispatch_failed"
      ? "stuck"
      : status === "completed"
        ? "done"
        : status === "running"
          ? "working"
          : status === "cancelled"
            ? "ended"
            : "waiting";
  const phase =
    status === "failed" ||
    status === "dispatch_failed" ||
    status === "paused_auth" ||
    status === "needs_review"
      ? "needs"
      : status === "completed" || status === "cancelled"
        ? "finished"
        : "active";
  return (
    <StateBadge
      option={{ label: runStatusLabel(status), stage }}
      phase={phase}
    />
  );
}

export function WorkMaintenanceReceipt({
  receipt,
}: {
  receipt?: ScheduledJobs["maintenance"];
}) {
  const receiptAt = receipt?.completedAt ?? receipt?.startedAt;
  return (
    <>
      {receipt ? (
        <>
          <div className="flex flex-wrap items-center gap-x-2 text-sm">
            <EntityRefLink
              entity="run"
              id={receipt.runId}
              name="Daily maintenance"
              shortLabel="Run receipt"
            />
            <MaintenanceRunStatusBadge status={receipt.status} />
            {receiptAt && (
              <time dateTime={receiptAt} className="text-muted-foreground">
                {receipt.completedAt ? "Ended" : "Started"} {at(receiptAt)}
              </time>
            )}
          </div>
          <Disclosure summary="Recorded step outcomes" keepFolded>
            <MaintenanceOutcomes runId={receipt.runId} />
          </Disclosure>
        </>
      ) : (
        <p className="text-sm text-muted-foreground">
          Maintenance Run receipt unavailable.
        </p>
      )}
      <Disclosure summary="Maintenance scope" keepFolded>
        <WorkEffects explanation={RUN_KINDS.maintenance.explanation} />
      </Disclosure>
      <Link
        to="/settings/maintenance"
        className="w-fit text-sm text-link hover:underline"
      >
        Maintenance settings &amp; repair tools
      </Link>
    </>
  );
}

export function WorkDuplicateScan() {
  return (
    <>
      <p className="text-sm text-muted-foreground">
        Purchase discovery includes duplicate checks for photo purchases and
        financial transactions, plus the likely-duplicates scan. Record updates
        can also trigger duplicate checks.
      </p>
      <Link
        to="/work"
        search={{ cluster: LIKELY_DUPLICATES_CLUSTER_KEY }}
        className="w-fit text-sm text-link hover:underline"
      >
        Compare likely duplicates
      </Link>
    </>
  );
}
