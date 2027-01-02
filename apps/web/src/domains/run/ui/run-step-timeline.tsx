import { countLabel } from "@cubby/schemas/values/pluralize";
import { cn } from "cn";
import { type ReactNode, useState } from "react";

import { formatInstant } from "~/lib/date-format";
import { formatDuration } from "~/lib/format-duration";
import { formatCount } from "~/lib/number-format";
import { toggleInSet } from "~/lib/toggle-in-set";
import { InspectableValue } from "~/ui/data-ink/inspectable-value";
import { MeterBar } from "~/ui/data-ink/meter-bar";
import {
  RecordDot,
  type RecordDotState,
  RecordList,
  RecordRow,
} from "~/ui/domain/record-list";
import { TrackTimeline } from "~/ui/domain/track-timeline";
import { ChevronRightIcon } from "~/ui/icons/chevron-right.gen";
import { LockIcon } from "~/ui/icons/lock.gen";
import { Badge } from "~/ui/primitives/badge";
import { Button } from "~/ui/primitives/button";
import { ProgressMeter, countedProgress } from "~/ui/primitives/progress-meter";
import { Disclosure } from "~/ui/surfaces/disclosure";
import { Panel } from "~/ui/surfaces/panel";

import { humanizeKey } from "../humanize-key";
import {
  INPUT_MODE_LABEL,
  type RunStepView,
  STEP_PHASE_LABEL,
  type StepPhase,
} from "./run-view-model";
import { StepPurpose } from "./work-definition";
import { WaitNotice } from "./work-status";

const DOT_STATE = {
  done: "done",
  running: "running",
  waiting: "waiting",
  paused: "waiting",
  failed: "failed",
  not_started: "not_reached",
} as const satisfies Record<StepPhase, RecordDotState>;

type ExecutionLaneId = "done" | "running" | "waiting" | "failed" | "queued";

const EXECUTION_LANE_SPEC: ReadonlyArray<{
  id: ExecutionLaneId;
  label: string;
  color: string;
}> = [
  { id: "done", label: "done", color: "var(--positive)" },
  { id: "running", label: "running", color: "var(--chart-1)" },
  { id: "waiting", label: "waiting", color: "var(--warning)" },
  { id: "failed", label: "failed", color: "var(--destructive)" },
  { id: "queued", label: "queued", color: "var(--chart-neutral)" },
];

const PHASE_BADGE_VARIANT = {
  done: "positive",
  running: "info",
  waiting: "warning",
  paused: "warning",
  failed: "destructive",
  not_started: "secondary",
} as const satisfies Record<
  StepPhase,
  "positive" | "info" | "warning" | "destructive" | "secondary"
>;

const PHASE_TO_LANE = {
  done: "done",
  running: "running",
  waiting: "waiting",
  paused: "waiting",
  failed: "failed",
  not_started: "queued",
} as const satisfies Record<StepPhase, ExecutionLaneId>;

function stepTrackSnippet(step: RunStepView): string | null {
  if (step.phase === "not_started") return null;
  if (step.mode === "count" && step.total !== null) {
    return `${formatCount(step.total - (step.left ?? 0))}/${formatCount(step.total)} ${step.unit}`;
  }
  if (step.processed > 0) {
    return `${formatCount(step.processed)} ${step.unit}`;
  }
  return STEP_PHASE_LABEL[step.phase];
}

const clock = (iso: string) => formatInstant(iso, "clock");

/** One funnel row: a reason or outcome with its count and share of the step. */
type BreakdownRow = {
  id: string;
  label: string;
  count: number;
  depth: 0 | 1 | 2;
  /** Mono reason code, or the drill into the ledger. */
  code?: string;
  candidate?: boolean;
  onShow?: () => void;
};

export type BreakdownGroup = {
  id: string;
  title: string;
  note: string;
  rows: BreakdownRow[];
};

/**
 * "Where the inputs went": upstream reason counts stored on the step, then
 * per-candidate outcomes from its published Suggestions. Shares are of the
 * group's first row.
 */
export function ReasonBreakdown({
  unit,
  processed,
  groups,
}: {
  unit: string;
  processed: number;
  groups: readonly BreakdownGroup[];
}) {
  const visible = groups.filter((group) => group.rows.length > 0);
  if (visible.length === 0) return null;
  return (
    <Disclosure
      defaultOpen
      summary={`Where the ${unit} went`}
      meta={`${formatCount(processed)} ${unit}`}
      className="text-xs"
    >
      <div className="mt-1.5 grid" data-testid="reason-breakdown">
        {visible.map((group) => {
          const base = Math.max(1, group.rows[0]?.count ?? 1);
          return (
            <div key={group.id} className="grid">
              <p className="flex flex-wrap items-baseline gap-2 pt-2 pb-0.5 text-2xs text-muted-foreground">
                <b className="text-xs font-semibold text-foreground">
                  {group.title}
                </b>
                {group.note}
              </p>
              {group.rows.map((row) => (
                <div
                  key={row.id}
                  className="grid min-h-6.5 grid-cols-[minmax(0,1fr)_4.5rem_10rem_7.25rem] items-center gap-3 border-t border-border/60 text-xs max-md:grid-cols-[minmax(0,1fr)_3.75rem_4rem] max-md:gap-2"
                >
                  <span
                    title={row.label}
                    className={cn(
                      "truncate",
                      row.depth === 0 && "font-semibold text-foreground-strong",
                      row.depth === 1 && "pl-4",
                      row.depth === 2 && "pl-8",
                    )}
                  >
                    {row.code ? (
                      <InspectableValue value={row.code}>
                        {row.label}
                      </InspectableValue>
                    ) : (
                      row.label
                    )}
                  </span>
                  <span className="text-right font-mono tabular-nums">
                    {formatCount(row.count)}
                  </span>
                  <span aria-hidden className="max-md:hidden">
                    <MeterBar
                      value={row.count}
                      max={base}
                      fillClassName={row.candidate ? "bg-info" : undefined}
                    />
                  </span>
                  <span className="min-w-0 truncate text-right">
                    {row.onShow ? (
                      <Button
                        type="button"
                        variant="link"
                        size="xs"
                        className="px-0"
                        onClick={row.onShow}
                      >
                        Show ↓
                      </Button>
                    ) : null}
                  </span>
                </div>
              ))}
            </div>
          );
        })}
      </div>
    </Disclosure>
  );
}

function InputBlock({ step }: { step: RunStepView }) {
  if (step.mode !== "count" || step.total === null) {
    return (
      <p className="flex flex-wrap items-baseline gap-x-3 text-xs">
        <span className="font-mono text-sm font-normal text-foreground-strong tabular-nums">
          {formatCount(step.processed)}
        </span>
        <span className="text-muted-foreground">
          {step.unit} so far
          {step.mode === "estimate" && step.total !== null
            ? ` · about ${formatCount(step.total)} provider estimate`
            : ""}
        </span>
      </p>
    );
  }
  const completed = step.total - (step.left ?? 0);
  return (
    <div className="grid gap-1.5">
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1 text-xs">
        <span>
          <span className="font-mono text-sm font-normal text-foreground-strong tabular-nums">
            {formatCount(completed)}
          </span>{" "}
          of{" "}
          <span className="font-mono text-sm font-normal text-foreground-strong tabular-nums">
            {formatCount(step.total)}
          </span>{" "}
          {step.unit}
        </span>
        <span className="ml-auto flex flex-wrap gap-3 text-muted-foreground max-md:ml-0 max-md:w-full">
          {step.fraction !== null ? (
            <span className="font-mono tabular-nums">
              {Math.floor(step.fraction * 100)}%
            </span>
          ) : null}
          {step.rate ? (
            <>
              <span>Step ETA: {step.rate.estimate}</span>
              <span>
                {formatCount(Math.round(step.rate.perMinute))} {step.unit}/min{" "}
                {step.rate.basis}
              </span>
            </>
          ) : step.ratePaused ? (
            <span>Rate paused</span>
          ) : step.phase === "running" ? (
            <span>Step ETA: Unknown — collecting progress intervals</span>
          ) : null}
        </span>
      </div>
      <ProgressMeter
        value={countedProgress({
          done: completed,
          total: step.total,
          unit: step.unit,
        })}
        label={null}
        paused={step.phase !== "running"}
      />
      <p className="flex items-start gap-1.5 text-xs text-muted-foreground">
        <LockIcon aria-hidden className="mt-0.5 size-3 shrink-0" />
        <span>
          Frozen at step start
          {step.countedAt ? ` (${clock(step.countedAt)})` : ""}:{" "}
          {formatCount(step.total)} {step.unit}
          {step.boundary ? ` within ${step.boundary}` : ""}. Later arrivals go
          to the next pass.
          {(step.tallies.find((tally) => tally.key === "removed")?.value ?? 0) >
          0
            ? ` ${formatCount(step.tallies.find((tally) => tally.key === "removed")?.value ?? 0)} left eligibility mid-step and count as removed.`
            : ""}
        </span>
      </p>
    </div>
  );
}

/** Where the last page's time went, per phase, with its query count. */
function PageWork({ page }: { page: NonNullable<RunStepView["page"]> }) {
  return (
    <div className="grid gap-1" data-testid="page-work">
      <p className="flex flex-wrap items-baseline gap-x-3 text-xs">
        <span className="font-medium text-foreground">Last page</span>
        <span className="font-mono text-muted-foreground tabular-nums">
          {formatDuration(page.totalMs)}
        </span>
        <span className="text-muted-foreground">
          {page.queries === null
            ? "queries not measured"
            : `${formatCount(page.queries)} queries/page`}
        </span>
      </p>
      {page.phases.map((phase) => (
        <div
          key={phase.phase}
          className="grid grid-cols-[minmax(0,8rem)_4.5rem_minmax(0,10rem)_auto] items-center gap-3 text-xs max-md:grid-cols-[minmax(0,1fr)_4rem_4rem]"
        >
          <span className="truncate" title={humanizeKey(phase.phase)}>
            {humanizeKey(phase.phase)}
          </span>
          <span className="text-right font-mono tabular-nums">
            {formatDuration(phase.ms)}
          </span>
          <MeterBar value={phase.share} max={1} />
          <span className="font-mono text-muted-foreground tabular-nums max-md:hidden">
            {Math.round(phase.share * 100)}%
            {page.concurrency[phase.phase] !== undefined
              ? ` · ${formatCount(page.concurrency[phase.phase] ?? 0)} in flight`
              : ""}
          </span>
        </div>
      ))}
    </div>
  );
}

/** The current step's facts beneath its title: action, input, tallies, wait, failures. */
function StepBody({
  step,
  breakdown,
  links,
}: {
  step: RunStepView;
  breakdown?: ReactNode;
  links?: ReactNode;
}) {
  return (
    <div className="mt-2.5 grid max-w-[53.75rem] gap-2.5">
      {step.action ? (
        <p className="flex flex-wrap items-center gap-2 text-sm">
          <span className="text-xs text-muted-foreground">Now</span>
          {step.action}
        </p>
      ) : null}
      <div className="grid gap-2.5 rounded-control bg-well/70 p-3">
        <InputBlock step={step} />
        {step.tallies.length > 0 ? (
          <dl
            aria-label={`${step.label} tallies`}
            className="flex flex-wrap items-center gap-1.5 pt-0.5"
          >
            {step.tallies.map((tally) => (
              <div
                key={tally.key}
                className="inline-flex items-baseline gap-1.5 rounded-full border border-hairline-soft bg-sheet px-2.5 py-0.5 text-xs"
              >
                <dt className="order-last text-muted-foreground">
                  {tally.label}
                </dt>
                <dd className="font-mono font-normal text-foreground-strong tabular-nums">
                  {formatCount(tally.value)}
                </dd>
              </div>
            ))}
          </dl>
        ) : null}
        {step.phase !== "not_started" && step.page ? (
          <div className="border-t border-hairline-soft pt-2">
            <PageWork page={step.page} />
          </div>
        ) : null}
      </div>
      {step.wait ? <WaitNotice wait={step.wait} /> : null}
      {step.errors.length ? (
        <div className="grid gap-1.5">
          <p className="text-xs font-medium text-destructive">
            {formatCount(step.failed)} failed
            {step.errors.length < step.failed
              ? ` · latest ${step.errors.length} shown`
              : ""}
          </p>
          <pre className="max-h-[30vh] overflow-auto rounded-control bg-destructive-surface px-2.5 py-2 font-mono text-xs/4.25 break-words whitespace-pre-wrap text-destructive">
            {step.errors
              .map(
                (error) =>
                  `${clock(error.at)}${error.ref ? ` ${error.ref}` : ""}  ${error.message}`,
              )
              .join("\n")}
          </pre>
        </div>
      ) : null}
      {breakdown}
      {links ? (
        <div className="flex flex-wrap gap-3.5 text-xs">{links}</div>
      ) : null}
    </div>
  );
}

function StepSummary({ step }: { step: RunStepView }) {
  if (step.phase === "not_started")
    return (
      <p className="mt-1 text-xs text-muted-foreground">
        {step.mode === "tally"
          ? "Counts as it goes."
          : "Counts its inputs when it starts."}
      </p>
    );
  const figures = [
    step.mode === "count" && step.total !== null
      ? `${formatCount(step.total - (step.left ?? 0))} of ${formatCount(step.total)} ${step.unit}`
      : `${formatCount(step.processed)} ${step.unit}`,
    ...step.tallies.map(
      (tally) => `${formatCount(tally.value)} ${tally.label.toLowerCase()}`,
    ),
  ];
  return (
    <p className="mt-1 flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
      {figures.map((figure, idx) => (
        <span key={figure} className="inline-flex items-center gap-1.5">
          {idx > 0 ? (
            <span aria-hidden="true" className="text-border-strong">
              ·
            </span>
          ) : null}
          <span className="font-mono text-foreground tabular-nums">
            {figure}
          </span>
        </span>
      ))}
    </p>
  );
}

/**
 * The Run's steps in order on the shared timeline rail. Each card says what
 * the step is for, its input mode and state; the step that is moving opens
 * with its count, rate, wait and reason breakdown.
 */
export function RunStepTimeline({
  steps,
  breakdownOf,
  linksOf,
  actionsOf,
}: {
  steps: readonly RunStepView[];
  breakdownOf?: (step: RunStepView) => ReactNode;
  linksOf?: (step: RunStepView) => ReactNode;
  actionsOf?: (step: RunStepView) => ReactNode;
}) {
  const initial = steps.find((step) =>
    ["running", "waiting", "paused", "failed"].includes(step.phase),
  )?.key;
  const [open, setOpen] = useState<ReadonlySet<string>>(
    () => new Set(initial ? [initial] : []),
  );
  const toggle = (key: string) =>
    setOpen((current) => toggleInSet(current, key));

  const activeLaneIds = new Set(steps.map((step) => PHASE_TO_LANE[step.phase]));
  const trackLanes = EXECUTION_LANE_SPEC.filter((lane) =>
    activeLaneIds.has(lane.id),
  );
  const doneCount = steps.filter((step) => step.phase === "done").length;
  const trackEvents = steps.map((step) => {
    const snippet = stepTrackSnippet(step);
    const timestamp =
      step.durationMs !== null
        ? formatDuration(step.durationMs)
        : step.startedAt
          ? clock(step.startedAt)
          : "—";
    return {
      id: step.key,
      lane: PHASE_TO_LANE[step.phase],
      title: (
        <span className="inline-flex min-w-0 items-baseline gap-2">
          <span
            title={step.label}
            className="truncate font-medium text-foreground-strong"
          >
            {step.label}
          </span>
          {snippet ? (
            <span className="shrink-0 font-mono text-2xs text-muted-foreground tabular-nums">
              {snippet}
            </span>
          ) : null}
        </span>
      ),
      timestamp,
      onSelect:
        step.phase !== "not_started" ? () => toggle(step.key) : undefined,
    };
  });

  return (
    <div className="grid min-w-0 gap-3">
      {steps.length > 0 ? (
        <Panel tone="default" flush className="p-3.5">
          <TrackTimeline
            subtitle={`${formatCount(doneCount)} of ${countLabel(steps.length, "step", { formatted: true })} done`}
            title="Execution tracks"
            ariaLabel="Step execution tracks"
            lanes={trackLanes}
            events={trackEvents}
          />
        </Panel>
      ) : null}
      <Panel tone="default" flush className="overflow-hidden px-4 py-1">
        <RecordList variant="timeline" aria-label="Steps">
          {steps.map((step) => {
            const expanded = open.has(step.key);
            const started = step.phase !== "not_started";
            return (
              <RecordRow
                key={step.key}
                data-testid={`run-step-${step.key}`}
                leading={
                  <RecordDot
                    state={DOT_STATE[step.phase]}
                    label={STEP_PHASE_LABEL[step.phase]}
                    spoken={false}
                  />
                }
                primary={
                  <span className="flex min-w-0 flex-wrap items-center gap-1.5">
                    {started ? (
                      <button
                        type="button"
                        aria-expanded={expanded}
                        onClick={() => toggle(step.key)}
                        className="inline-flex min-w-0 items-center gap-1.5 rounded-sm outline-none focus-visible:ring-2 focus-visible:ring-ring max-md:min-h-11"
                      >
                        <ChevronRightIcon
                          aria-hidden
                          className={cn(
                            "size-3.5 text-muted-foreground transition-transform duration-(--brand-motion-fast) ease-cozy motion-reduce:transition-none",
                            expanded && "rotate-90",
                          )}
                        />
                        <h3 className="text-sm font-semibold text-foreground-strong">
                          {step.label}
                        </h3>
                      </button>
                    ) : (
                      <h3 className="text-sm font-medium text-muted-foreground">
                        {step.label}
                      </h3>
                    )}
                    <Badge
                      variant={PHASE_BADGE_VARIANT[step.phase]}
                      size="sm"
                      radius="full"
                      className="px-2"
                    >
                      <InspectableValue value={step.phase}>
                        {STEP_PHASE_LABEL[step.phase]}
                      </InspectableValue>
                    </Badge>
                    <span className="inline-flex h-4.5 items-center rounded-full bg-well px-2 text-2xs text-muted-foreground">
                      <InspectableValue value={step.mode}>
                        {INPUT_MODE_LABEL[step.mode]}
                      </InspectableValue>
                    </span>
                  </span>
                }
                trailing={
                  step.startedAt ? (
                    <span className="font-mono text-xs text-muted-foreground tabular-nums">
                      {clock(step.startedAt)}
                      {step.durationMs !== null
                        ? ` · ${formatDuration(step.durationMs)}`
                        : ""}
                    </span>
                  ) : null
                }
                clip={false}
                stacked
                secondary={
                  <>
                    {step.purpose ? (
                      <StepPurpose purpose={step.purpose} scope={step.scope} />
                    ) : null}
                    {expanded ? null : <StepSummary step={step} />}
                  </>
                }
                detail={
                  expanded ? (
                    <StepBody
                      step={step}
                      breakdown={breakdownOf?.(step)}
                      links={linksOf?.(step)}
                    />
                  ) : null
                }
                actions={actionsOf?.(step)}
              />
            );
          })}
        </RecordList>
      </Panel>
    </div>
  );
}
