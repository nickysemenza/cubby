import type {
  MaintenanceRunSummary,
  MaintenanceStatus,
} from "@cubby/schemas/maintenance";
import { countLabel } from "@cubby/schemas/values/pluralize";
import { useQuery } from "@tanstack/react-query";
import { cn } from "cn";
import pluralize from "pluralize";
import type { ReactNode } from "react";

import { runPollInterval } from "~/domains/run/ui/run-polling";
import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { useActionMutation } from "~/entity/hooks/use-action-mutation";
import { maintenance } from "~/integrations/tanstack-query/generated/domains/maintenance.gen";
import { formatInstant } from "~/lib/date-format";
import { formatDuration } from "~/lib/format-duration";
import { scheduleLabel } from "~/lib/household-schedule";
import { formatCount } from "~/lib/number-format";
import { scheduledJobDescriptor } from "~/lib/schedule-descriptors";
import { StateBadge } from "~/ui/domain/state-badge";
import { WarningIcon } from "~/ui/icons/warning.gen";
import { Badge } from "~/ui/primitives/badge";
import { Button } from "~/ui/primitives/button";
import { Description } from "~/ui/primitives/description";
import { EmptyState } from "~/ui/primitives/empty-state";
import { QueryError } from "~/ui/primitives/error-display";
import { LoadingLine } from "~/ui/primitives/loading-line";
import { ProgressMeter, countedProgress } from "~/ui/primitives/progress-meter";
import { Disclosure } from "~/ui/surfaces/disclosure";
import { Panel } from "~/ui/surfaces/panel";
import { Row } from "~/ui/surfaces/row";
import { Stack } from "~/ui/surfaces/stack";

/** Poll while a pass runs; an idle card has nothing to watch. */
const maintenanceRefetchInterval = (
  data: MaintenanceStatus | undefined,
): number | false => runPollInterval(data?.active ?? undefined, 5_000);

const BACKLOG: ReadonlyArray<{
  key: keyof MaintenanceStatus["backlog"];
  noun: string;
  detail: string;
  /** Terminal outcomes a retry must re-admit, not backlog still draining. */
  problem?: boolean;
}> = [
  {
    key: "staleImageMetadata",
    noun: "image",
    detail: "awaiting EXIF/GPS extraction",
  },
  {
    key: "originalsMissing",
    noun: "original",
    detail: "missing in storage",
    problem: true,
  },
  {
    key: "metadataExtractionFailed",
    noun: "image",
    detail: "whose EXIF/GPS extraction kept failing",
    problem: true,
  },
  {
    key: "staleRecipeTotals",
    noun: "recipe",
    detail: "awaiting cost / nutrition totals",
  },
  {
    key: "unembeddedEntities",
    noun: "record",
    detail: "awaiting a search embedding",
  },
  {
    key: "pendingUploads",
    noun: "upload",
    detail: "abandoned more than a day ago",
  },
];

/** The daily pass: Run now, the last or running pass, and every backlog it drains. */
export function MaintenanceRunCard() {
  const status = useQuery({
    ...maintenance.status.queryOptions(),
    refetchInterval: (query) => maintenanceRefetchInterval(query.state.data),
  });
  const launch = useActionMutation({
    mutationFn: maintenance.run.mutationOptions,
    onSuccess: () => void status.refetch(),
    success: (data) => (
      <span className="inline-flex flex-wrap items-center gap-1">
        {data.existing ? "Already running:" : "Started"}
        <EntityRefLink entity="run" id={data.runId} />
      </span>
    ),
  });
  const data = status.data;
  const active = data?.active ?? null;

  let body: ReactNode;
  if (status.isError) {
    body = <QueryError query={status} title="maintenance status" />;
  } else if (!data) {
    body = <LoadingLine label="Checking maintenance status…" />;
  } else {
    body = (
      <Stack gap="md">
        {active ? (
          <ActivePass run={active} />
        ) : data.last ? (
          <LastPass run={data.last} />
        ) : (
          <Description size="xs">No maintenance pass has run yet.</Description>
        )}
        <Disclosure summary="Backlog">
          <Backlog status={data} />
        </Disclosure>
      </Stack>
    );
  }

  return (
    <Stack gap="md" data-testid="maintenance-run-card">
      <Row align="start" justify="between" gap="md" wrap>
        <Description size="xs">
          {active
            ? `Started ${formatInstant(active.startedAt, "dateShortTime")}${active.trigger === "scheduled" ? " by the daily schedule" : ""}. One pass at a time.`
            : `${scheduleLabel(scheduledJobDescriptor("daily-maintenance"))}. Each pass runs the declared upkeep steps and keeps their outcomes. Other background work has its own kernel claims.`}
        </Description>
        <Button
          size="sm"
          variant="outline"
          disabled={Boolean(active) || launch.isPending || !data}
          onClick={() => launch.mutate(undefined)}
        >
          {active ? "Running…" : launch.isPending ? "Starting…" : "Run now"}
        </Button>
      </Row>
      {body}
    </Stack>
  );
}

function ActivePass({ run }: { run: MaintenanceRunSummary }) {
  const step = run.current;
  return (
    <Panel tone="muted" className="space-y-2 px-3 py-2">
      <Row justify="between" gap="md" wrap>
        <span className="text-sm">
          {step ? (
            <>
              Step {step.position} of {run.steps} ·{" "}
              <span className="font-medium">{step.label}</span>
            </>
          ) : (
            "Finishing…"
          )}
        </span>
        <EntityRefLink entity="run" id={run.runId} />
      </Row>
      {step && step.left !== null && step.found > 0 && (
        <ProgressMeter
          value={countedProgress({
            done: step.done + step.skipped,
            failed: step.failed,
            total: step.found,
            unit: "items",
          })}
          label={`${formatCount(step.done + step.failed + step.skipped)} of ${formatCount(step.found)} · ${formatCount(step.left)} left`}
        />
      )}
      {run.status === "paused_auth" && step?.pausedReason && (
        <span className="text-xs text-warning-ink">
          Paused: {step.pausedReason}
          {step.pausedUntil &&
            `. Resumes after ${formatInstant(step.pausedUntil, "dateShortTime")}`}
        </span>
      )}
    </Panel>
  );
}

function LastPass({ run }: { run: MaintenanceRunSummary }) {
  const duration = run.endedAt
    ? formatDuration(Date.parse(run.endedAt) - Date.parse(run.startedAt))
    : null;
  const failed = run.status !== "completed";
  return (
    <Panel
      tone="muted"
      className="flex flex-wrap items-center justify-between gap-3 px-3 py-2"
    >
      <span className="flex flex-wrap items-center gap-2 text-sm">
        <StateBadge
          option={{
            label: failed ? "Failed" : "Completed",
            stage: failed ? "stuck" : "done",
          }}
          phase={failed ? "needs" : "finished"}
        />
        <span>
          Last run{" "}
          <span className="font-medium">
            {formatInstant(run.startedAt, "dateShortTime")}
          </span>
          {duration && ` · ${duration}`}
          {failed && (
            <span className="text-warning-ink">
              {" · "}
              {run.failedSteps > 0
                ? `${countLabel(run.failedSteps, "step", { formatted: true })} with failures`
                : (run.failure?.split("\n", 1)[0] ?? run.status)}
            </span>
          )}
        </span>
      </span>
      <EntityRefLink entity="run" id={run.runId} />
    </Panel>
  );
}

function Backlog({ status }: { status: MaintenanceStatus }) {
  const lines = BACKLOG.filter((line) => status.backlog[line.key] > 0);
  return (
    <Stack gap="sm">
      {lines.length ? (
        <ul className="flex flex-col gap-1">
          {lines.map((line) => (
            <li key={line.key} className="flex items-baseline gap-2 text-sm">
              <span className="min-w-12 text-right font-mono tabular-nums">
                {formatCount(status.backlog[line.key])}
              </span>
              <span
                className={cn(
                  "inline-flex flex-wrap items-center gap-1.5",
                  line.problem && "text-destructive",
                )}
              >
                {line.problem && (
                  <WarningIcon
                    aria-hidden
                    className="size-3.5 shrink-0 text-destructive"
                  />
                )}
                <span>
                  {pluralize(line.noun, status.backlog[line.key])} {line.detail}
                </span>
                {line.problem && (
                  <Badge variant="destructive" size="xs">
                    {line.key === "originalsMissing" ? "Missing" : "Failed"}
                  </Badge>
                )}
              </span>
            </li>
          ))}
        </ul>
      ) : (
        <EmptyState size="inline">Nothing waiting.</EmptyState>
      )}
    </Stack>
  );
}
