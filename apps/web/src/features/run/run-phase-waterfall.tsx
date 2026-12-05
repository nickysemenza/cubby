import {
  kernelStageLabel,
  machineryCostLabel,
} from "@cubby/schemas/field-envelope-presentation";
import { kernelStage } from "@cubby/schemas/kernel/stage";
import type { RunWork } from "@cubby/schemas/kernel/work";
import type { ProgressValue } from "@cubby/schemas/progress";
import type { RunHealth } from "@cubby/schemas/run-health";
import { useQuery } from "@tanstack/react-query";
import { cn } from "cn";
import type { CSSProperties } from "react";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { machinery as machineryOperations } from "~/integrations/tanstack-query/generated/domains/machinery.gen";
import { formatDuration } from "~/lib/format-duration";
import { formatCount } from "~/lib/number-format";
import { ProgressMeter } from "~/ui/feedback/progress-meter";
import { Disclosure } from "~/ui/layout/disclosure";

import { clockTime, isHoldCause, waitCauseLabel } from "./run-health-model";
import { runHealthPollInterval } from "./run-polling";
import {
  humanizeKey,
  type RunOverview,
  STEP_PHASE_LABEL,
  type StepSegment,
} from "./run-view-model";

/** The kernel scopes, asks and passes carrying a Run, on the health cadence. */
export function useRunMachinery(
  runId: string,
  health: Pick<RunHealth, "verdict"> | undefined,
) {
  return useQuery({
    ...machineryOperations.runWork.queryOptions({ runId }),
    refetchInterval: () => runHealthPollInterval(health),
  });
}

type SpanKind = "computing" | "active" | "stalled" | "hold";
interface Span {
  key: string;
  start: number;
  end: number;
  kind: SpanKind;
  hold: string | null;
  durationMs: number;
}
interface Lane {
  phase: string;
  spans: Span[];
  computeMs: number;
  holdMs: number;
  openHold: string | null;
}

/**
 * One lane per phase (progress phases and Pass names), each span placed on a
 * shared clock. An open span carries the Run's verdict; a span with a wait
 * cause is a hold, never compute.
 */
export function phaseLanes(health: RunHealth, now: number) {
  const lanes = new Map<string, Lane>();
  let start = Number.POSITIVE_INFINITY;
  let end = Number.NEGATIVE_INFINITY;
  health.phases.forEach((phase, index) => {
    const from = Date.parse(phase.startedAt);
    const open = phase.endedAt === null;
    const to = open ? Math.max(now, from) : Date.parse(phase.endedAt ?? "");
    if (!Number.isFinite(from) || !Number.isFinite(to)) return;
    const hold = isHoldCause(phase.waitCause) ? phase.waitCause : null;
    const kind: SpanKind = hold
      ? "hold"
      : !open
        ? "computing"
        : health.verdict === "stalled"
          ? "stalled"
          : "active";
    const lane = lanes.get(phase.phase) ?? {
      phase: phase.phase,
      spans: [],
      computeMs: 0,
      holdMs: 0,
      openHold: null,
    };
    const durationMs = phase.durationMs ?? Math.max(0, to - from);
    lane.spans.push({
      key: `${phase.phase}:${index}`,
      start: from,
      end: to,
      kind,
      hold,
      durationMs,
    });
    if (kind === "hold") lane.holdMs += durationMs;
    else lane.computeMs += durationMs;
    if (open && hold) lane.openHold = hold;
    lanes.set(phase.phase, lane);
    start = Math.min(start, from);
    end = Math.max(end, to);
  });
  return {
    lanes: [...lanes.values()],
    start,
    span: Math.max(1, end - start),
  };
}

const HATCH: CSSProperties = {
  backgroundImage:
    "repeating-linear-gradient(135deg, var(--queued) 0 1.5px, transparent 1.5px 4px)",
};
const SPAN_CLASS: Record<SpanKind, string> = {
  computing: "bg-muted-foreground",
  active: "bg-running",
  stalled: "bg-stalled-mark",
  hold: "border border-queued",
};
const SPAN_LABEL: Record<SpanKind, string> = {
  computing: "Computed",
  active: "Computing now",
  stalled: "Stalled",
  hold: "Held",
};

/**
 * The Run's phase and machinery waterfall: the step strip for step-ledger
 * Runs, one lane per phase with compute drawn solid and holds hatched, and
 * the kernel scopes, asks and passes behind it.
 */
export function RunPhaseWaterfall({
  health,
  machinery,
  overview,
  waitUntil,
  now,
}: {
  health: RunHealth;
  machinery: RunWork | undefined;
  overview?: RunOverview | null;
  /** When the open hold lifts, for its lane's trailing text. */
  waitUntil: string | null;
  now: number;
}) {
  const { lanes, start, span } = phaseLanes(health, now);
  return (
    <div className="grid min-w-0 gap-3" data-testid="run-phase-waterfall">
      {overview ? <StepSummary overview={overview} /> : null}
      {lanes.length ? (
        <div className="grid min-w-0 gap-1">
          <ul aria-label="Run phases" className="grid min-w-0">
            {lanes.map((lane) => (
              <li
                key={lane.phase}
                className="grid min-h-(--table-row-height) min-w-0 grid-cols-[minmax(0,9rem)_minmax(4rem,1fr)_auto] items-center gap-x-3 border-b border-border text-sm"
              >
                <span className="truncate" title={lane.phase}>
                  {humanizeKey(lane.phase)}
                </span>
                <span
                  aria-hidden
                  className="relative h-2.5 min-w-0 overflow-hidden rounded-[2px] bg-muted"
                >
                  {lane.spans.map((item) => (
                    <span
                      key={item.key}
                      title={`${SPAN_LABEL[item.kind]}${item.hold ? ` · ${waitCauseLabel(item.hold)}` : ""} · ${formatDuration(item.durationMs)}`}
                      className={cn(
                        "absolute inset-y-0 min-w-0.5",
                        SPAN_CLASS[item.kind],
                      )}
                      style={{
                        left: `${((item.start - start) / span) * 100}%`,
                        width: `${((item.end - item.start) / span) * 100}%`,
                        ...(item.kind === "hold" ? HATCH : undefined),
                      }}
                    />
                  ))}
                </span>
                <span className="font-mono text-xs whitespace-nowrap text-muted-foreground tabular-nums">
                  {formatDuration(lane.computeMs)}
                  {lane.holdMs ? ` + ${formatDuration(lane.holdMs)} held` : ""}
                  {lane.openHold && waitUntil
                    ? ` · until ${clockTime(waitUntil)}`
                    : ""}
                </span>
                <span className="sr-only">
                  {lane.spans
                    .map(
                      (item) =>
                        `${SPAN_LABEL[item.kind]}${item.hold ? ` (${waitCauseLabel(item.hold)})` : ""} ${formatDuration(item.durationMs)}`,
                    )
                    .join(", ")}
                </span>
              </li>
            ))}
          </ul>
          <WaterfallLegend />
        </div>
      ) : (
        <p className="text-sm text-muted-foreground">
          No phase timing recorded for this Run yet.
        </p>
      )}
      <MachineryList machinery={machinery} />
    </div>
  );
}

function WaterfallLegend() {
  const swatch = "inline-block h-2 w-3 rounded-[2px]";
  return (
    <p className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
      <span className="inline-flex items-center gap-1">
        <span aria-hidden className={cn(swatch, "bg-running")} />
        Computing now
      </span>
      <span className="inline-flex items-center gap-1">
        <span aria-hidden className={cn(swatch, "bg-muted-foreground")} />
        Computed
      </span>
      <span className="inline-flex items-center gap-1">
        <span
          aria-hidden
          className={cn(swatch, "border border-queued")}
          style={HATCH}
        />
        Held (quiet hours, rate limit, funding, write gate)
      </span>
    </p>
  );
}

type ProgressPart = NonNullable<ProgressValue["parts"]>[number];
const SEGMENT_STATE = {
  done: "done",
  running: "active",
  waiting: "active",
  paused: "queued",
  failed: "failed",
  not_started: "queued",
} as const satisfies Record<StepSegment["phase"], ProgressPart["state"]>;

/**
 * A step-ledger Run's honest overall status: the current step's own count
 * line and one segment per step, each filled by that step's frozen count.
 * Steps count their inputs when they start, so there is never one blended
 * percentage.
 */
function StepSummary({ overview }: { overview: RunOverview }) {
  const { current, steps, segments } = overview;
  if (steps.length === 0) return null;
  const later = steps.some((step) => step.phase === "not_started");
  const count = (phase: StepSegment["phase"]) =>
    segments.filter((segment) => segment.phase === phase).length;
  return (
    <div className="grid gap-1.5" data-testid="run-step-strip">
      <p className="flex flex-wrap items-baseline gap-x-2.5 gap-y-1 text-sm tabular-nums">
        <strong className="font-semibold text-foreground-strong">
          Step {overview.currentIndex + 1} of {steps.length}
        </strong>
        {current ? (
          <>
            <span className="text-foreground">{current.label}</span>
            <span className="text-xs text-muted-foreground">
              {current.mode === "count" && current.total !== null
                ? `${formatCount(current.total - (current.left ?? 0))} of ${formatCount(current.total)} ${current.unit} done`
                : `${formatCount(current.processed)} ${current.unit} so far`}
            </span>
          </>
        ) : null}
      </p>
      <p className="sr-only">
        {steps
          .map((step) => `${step.label}: ${STEP_PHASE_LABEL[step.phase]}`)
          .join(", ")}
      </p>
      <ProgressMeter
        className="max-w-[32.5rem]"
        label={null}
        value={{
          done: count("done"),
          failed: count("failed"),
          active: count("running") + count("waiting"),
          stalled: 0,
          queued: count("paused") + count("not_started"),
          total: steps.length,
          unit: "steps",
          parts: segments.map((segment) => ({
            label: segment.label,
            state: SEGMENT_STATE[segment.phase],
          })),
        }}
        paused={current?.phase === "paused"}
      />
      {later ? (
        <span className="text-xs text-muted-foreground">
          Later steps count their inputs when they start, so there is no overall
          percentage.
        </span>
      ) : null}
    </div>
  );
}

/** The kernel scopes, asks and passes carrying the Run, grouped by stage. */
function MachineryList({ machinery }: { machinery: RunWork | undefined }) {
  if (!machinery) return null;
  const rows = [
    ...machinery.scopes.map((scope) => ({
      key: `scope:${scope.kind}:${scope.key}`,
      label: scope.label,
      stage: scope.stage,
      detail: scope,
      record: scope.record,
    })),
    ...machinery.asks.map((ask) => ({
      key: `ask:${ask.inputHash}`,
      label: ask.label,
      stage: ask.stage,
      detail: ask,
      record: ask.record,
    })),
    ...machinery.passes.map((pass) => ({
      key: `pass:${pass.name}:${pass.key}`,
      label: pass.label,
      stage: pass.stage,
      detail: pass,
      record: null,
    })),
  ];
  const meta = `${formatCount(machinery.scopes.length)} scopes · ${formatCount(machinery.asks.length)} asks · ${formatCount(machinery.passes.length)} passes · ${machineryCostLabel(machinery.totalCostMicros)}`;
  if (!rows.length)
    return (
      <p className="text-sm text-muted-foreground">
        Cubby has recorded no work for this Run yet.
      </p>
    );
  return (
    <Disclosure trace summary="Scopes, asks and passes" meta={meta}>
      <div className="grid min-w-0 gap-3 pt-2 text-sm break-words">
        {kernelStage.options.map((stage) => {
          const group = rows.filter((row) => row.stage === stage);
          return group.length ? (
            <section
              key={stage}
              aria-label={kernelStageLabel(stage)}
              className="grid min-w-0 gap-1"
            >
              <h3 className="font-medium tabular-nums">
                {kernelStageLabel(stage)} · {group.length}
              </h3>
              <ul>
                {group.map((row) => (
                  <li
                    key={row.key}
                    className="grid min-w-0 gap-0.5 border-b border-border py-1.5"
                  >
                    <span className="flex min-w-0 flex-wrap items-baseline gap-x-2">
                      <span className="min-w-0">{row.label}</span>
                      {row.record ? (
                        <EntityRefLink
                          entity={row.record.entity}
                          id={row.record.id}
                        />
                      ) : null}
                      <span className="font-mono text-xs text-muted-foreground tabular-nums">
                        {formatCount(row.detail.attempts)} attempts ·{" "}
                        {machineryCostLabel(row.detail.costMicros)}
                        {"waitCause" in row.detail && row.detail.waitCause
                          ? ` · ${waitCauseLabel(row.detail.waitCause)}`
                          : ""}
                      </span>
                    </span>
                    {row.detail.lastError ? (
                      <pre className="font-mono text-xs break-words whitespace-pre-wrap text-destructive">
                        {row.detail.lastError}
                      </pre>
                    ) : null}
                  </li>
                ))}
              </ul>
            </section>
          ) : null;
        })}
      </div>
    </Disclosure>
  );
}
