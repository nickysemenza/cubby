import type { ProgressValue } from "@cubby/schemas/progress";
import type { RunHealth } from "@cubby/schemas/run-health";
import { cn } from "cn";
import type { CSSProperties } from "react";

import { formatDuration } from "~/lib/format-duration";
import { formatCount } from "~/lib/number-format";
import { ChartRange } from "~/ui/data-ink/chart-range";
import { ProgressMeter } from "~/ui/primitives/progress-meter";

import { humanizeKey } from "../humanize-key";
import type { RunDetail } from "../run.contract";
import { clockTime, isHoldCause, waitCauseLabel } from "./run-health-model";
import {
  type RunOverview,
  STEP_PHASE_LABEL,
  type StepSegment,
} from "./run-view-model";

type SpanKind =
  | "computing"
  | "active"
  | "stalled"
  | "hold"
  | "step"
  | "operation";
type Operation = RunDetail["operations"][number];

export const RUN_CLOCK_GRID =
  "grid min-w-0 grid-cols-[minmax(0,5rem)_minmax(0,1fr)_4.5rem] gap-x-2 sm:grid-cols-[minmax(0,8rem)_minmax(0,1fr)_6rem]";

export type RunClock = { start: number; end: number };
interface Span {
  key: string;
  start: number;
  end: number;
  kind: SpanKind;
  hold: string | null;
  durationMs: number | null;
  open?: boolean;
}
interface Lane {
  phase: string;
  label?: string;
  child?: boolean;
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
function phaseLanes(health: RunHealth, now: number) {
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
      open,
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

function childLanes(
  health: RunHealth,
  overview: RunOverview | null | undefined,
  operations: readonly Operation[],
  now: number,
): Lane[] {
  const laneFor = (
    key: string,
    label: string,
    kind: "step" | "operation",
    from: string,
    to: string | null,
    active: boolean,
  ): Lane | null => {
    const start = Date.parse(from);
    const end = to ? Date.parse(to) : active ? Math.max(now, start) : start;
    if (!Number.isFinite(start) || !Number.isFinite(end)) return null;
    const durationMs = to || active ? Math.max(0, end - start) : null;
    return {
      phase: key,
      label,
      child: true,
      computeMs: 0,
      holdMs: 0,
      openHold: null,
      spans: [{ key, kind, start, end, hold: null, durationMs, open: active }],
    };
  };
  const live = health.verdict !== "ended";
  const steps = (overview?.steps ?? []).flatMap((step) => {
    if (!step.startedAt) return [];
    const lane = laneFor(
      `step:${step.key}`,
      step.label,
      "step",
      step.startedAt,
      step.endedAt,
      live &&
        !step.endedAt &&
        (step.phase === "running" || step.phase === "waiting"),
    );
    return lane ? [lane] : [];
  });
  const byKind = new Map<string, Lane>();
  for (const op of operations) {
    const lane = laneFor(
      op.operationId,
      humanizeKey(op.kind),
      "operation",
      op.startedAt,
      op.completedAt,
      live && !op.completedAt && op.state === "started",
    );
    if (!lane) continue;
    const existing = byKind.get(op.kind);
    if (existing) existing.spans.push(...lane.spans);
    else byKind.set(op.kind, { ...lane, phase: `operation:${op.kind}` });
  }
  return [...steps, ...byKind.values()];
}

function spanLabel(item: Span) {
  return [
    SPAN_LABEL[item.kind],
    item.hold ? waitCauseLabel(item.hold) : null,
    item.open ? "open" : null,
    item.durationMs === null
      ? "Duration unavailable"
      : formatDuration(item.durationMs),
  ]
    .filter(Boolean)
    .join(" · ");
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
  step: "bg-chart-4",
  operation: "bg-chart-6",
};
const SPAN_LABEL: Record<SpanKind, string> = {
  computing: "Computed",
  active: "Computing now",
  stalled: "Stalled",
  hold: "Held",
  step: "Step elapsed",
  operation: "Public operation elapsed",
};

export interface WaterfallMarker {
  id: string;
  atMs: number;
  label: string;
  kind: "turn" | "error" | "outcome";
}

/**
 * The Run's phase waterfall: the step strip for step-ledger Runs and one
 * lane per phase with compute drawn solid and holds hatched. Supports
 * time-axis ticks, a live `now` hairline, beat markers, and Clock Lock scrub.
 */
export function RunPhaseWaterfall({
  health,
  overview,
  operations = [],
  clock,
  waitUntil,
  now,
  markers,
  cursorMs,
  onSelectTime,
  onLockTime,
  onSelectMarker,
  compact = false,
}: {
  health: RunHealth;
  overview?: RunOverview | null;
  operations?: readonly Operation[];
  clock?: RunClock;
  /** When the open hold lifts, for its lane's trailing text. */
  waitUntil: string | null;
  now: number;
  /** Optional turn/beat markers placed along the shared time axis. */
  markers?: readonly WaterfallMarker[];
  /** Currently locked or hovered timestamp (ms since epoch) for Clock Lock. */
  cursorMs?: number | null;
  onSelectTime?: (atMs: number | null) => void;
  onLockTime?: (atMs: number) => void;
  onSelectMarker?: (markerId: string) => void;
  compact?: boolean;
}) {
  const phases = phaseLanes(health, now);
  const children = childLanes(health, overview, operations, now);
  const lanes = [...phases.lanes, ...children];
  const spans = children.flatMap((lane) => lane.spans);
  const start =
    clock?.start ?? Math.min(phases.start, ...spans.map((item) => item.start));
  const end =
    clock?.end ??
    Math.max(
      Number.isFinite(phases.start) ? phases.start + phases.span : -Infinity,
      ...spans.map((item) => item.end),
    );
  const span = Math.max(1, end - start);
  const hasRange = Number.isFinite(start) && lanes.length > 0;
  const liveRun = health.verdict !== "ended";
  const pctOf = (atMs: number) =>
    Math.max(0, Math.min(100, ((atMs - start) / span) * 100));
  const cursorPct =
    hasRange && cursorMs !== null && cursorMs !== undefined
      ? pctOf(cursorMs)
      : null;

  return (
    <div className="grid min-w-0 gap-2.5" data-testid="run-phase-waterfall">
      {overview ? <StepSummary overview={overview} /> : null}
      {hasRange ? (
        <div className="grid min-w-0 gap-1">
          <div
            className={cn(
              RUN_CLOCK_GRID,
              "items-center text-2xs text-muted-foreground tabular-nums",
            )}
          >
            <span className="font-medium">Waterfall</span>
            <div className="flex min-w-0 items-center justify-between font-mono">
              <span>0s</span>
              <span className="hidden sm:inline">
                {formatDuration(span / 2)}
              </span>
              <span>
                {liveRun ? "Now · " : ""}
                {formatDuration(span)}
              </span>
            </div>
            <span className="text-right font-mono">Elapsed</span>
          </div>
          <ul
            aria-label="Run phases, steps and public operations"
            className="grid min-w-0"
          >
            {lanes.map((lane) => {
              const label = lane.label ?? humanizeKey(lane.phase);
              const last = lane.spans.at(-1);
              const atPointer = (event: {
                currentTarget: HTMLElement;
                clientX: number;
              }) => {
                const rect = event.currentTarget.getBoundingClientRect();
                return (
                  start +
                  Math.max(
                    0,
                    Math.min(
                      1,
                      (event.clientX - rect.left) / (rect.width || 1),
                    ),
                  ) *
                    span
                );
              };
              const elapsed = lane.child
                ? (last?.durationMs ?? null)
                : lane.computeMs;
              const repeatedOperation =
                last?.kind === "operation" && lane.spans.length > 1;
              return (
                <li
                  key={lane.phase}
                  className={cn(
                    RUN_CLOCK_GRID,
                    "items-center border-b border-border text-sm",
                    compact ? "min-h-7 py-0.5" : "min-h-(--table-row-height)",
                  )}
                >
                  <span
                    className={cn(
                      "truncate text-xs font-medium text-foreground",
                      lane.child && "pl-2",
                    )}
                    title={label}
                  >
                    {label}
                  </span>
                  <div className="relative h-4 min-w-0 rounded-[2px] bg-muted focus-within:ring-2 focus-within:ring-ring">
                    {onSelectTime ? (
                      <ChartRange
                        aria-label={`${label} timeline position`}
                        aria-valuetext={formatDuration(
                          Math.max(0, (cursorMs ?? start) - start),
                        )}
                        min={0}
                        max={span}
                        step={Math.max(1, span / 120)}
                        value={Math.max(
                          0,
                          Math.min(span, (cursorMs ?? start) - start),
                        )}
                        onPointerMove={(event) => {
                          if (event.pointerType === "mouse" && !event.buttons)
                            onSelectTime(atPointer(event));
                        }}
                        onPointerLeave={() => onSelectTime(null)}
                        onPointerUp={(event) => {
                          if (event.pointerType === "mouse")
                            onLockTime?.(atPointer(event));
                        }}
                        onKeyDown={(event) => {
                          if (event.key === "Enter")
                            onLockTime?.(cursorMs ?? start);
                        }}
                        onChange={(event) =>
                          (onLockTime ?? onSelectTime)(
                            start + event.currentTarget.valueAsNumber,
                          )
                        }
                        className="absolute inset-0 z-10 h-full w-full cursor-crosshair opacity-0"
                      />
                    ) : null}
                    {lane.spans.map((item) => (
                      <span
                        key={item.key}
                        title={spanLabel(item)}
                        className={cn(
                          "absolute inset-y-0 min-w-0.5 rounded-[2px]",
                          SPAN_CLASS[item.kind],
                          item.open &&
                            "border-r border-dashed border-foreground opacity-70",
                        )}
                        style={{
                          left: `${pctOf(item.start)}%`,
                          width: `${Math.max(0, pctOf(item.end) - pctOf(item.start))}%`,
                          ...(item.kind === "hold" ? HATCH : undefined),
                        }}
                      />
                    ))}
                    {liveRun ? (
                      <span
                        aria-hidden
                        className="pointer-events-none absolute inset-y-0 right-0 w-px bg-running"
                      />
                    ) : null}
                    {cursorPct !== null ? (
                      <span
                        aria-hidden
                        className="pointer-events-none absolute inset-y-0 z-[1] w-px bg-urgency"
                        style={{ left: `${cursorPct}%` }}
                      />
                    ) : null}
                  </div>
                  <span
                    className="truncate text-right font-mono text-xs text-muted-foreground tabular-nums"
                    title={
                      lane.openHold && waitUntil
                        ? `Held until ${clockTime(waitUntil)}`
                        : last
                          ? `${repeatedOperation ? "Last started · " : ""}${spanLabel(last)}`
                          : undefined
                    }
                  >
                    {repeatedOperation ? "Last " : ""}
                    {elapsed == null ? "—" : formatDuration(elapsed)}
                    {lane.holdMs
                      ? ` + ${formatDuration(lane.holdMs)} held`
                      : ""}
                  </span>
                  <span className="sr-only">
                    {lane.spans.map(spanLabel).join(", ")}
                  </span>
                </li>
              );
            })}
          </ul>
          {markers?.length ? (
            <div className={cn(RUN_CLOCK_GRID, "items-center pt-0.5")}>
              <span className="text-2xs text-muted-foreground">
                Agent beats
              </span>
              <div className="relative h-3.5 min-w-0">
                <div
                  aria-hidden
                  className="absolute inset-x-0 top-1/2 h-px bg-border"
                />
                {markers.map((marker) => (
                  <button
                    key={marker.id}
                    type="button"
                    title={marker.label}
                    aria-label={marker.label}
                    onClick={() => onSelectMarker?.(marker.id)}
                    className={cn(
                      "absolute top-1/2 size-2 -translate-x-1/2 -translate-y-1/2 border border-card outline-none after:absolute after:-inset-2 after:content-[''] focus-visible:ring-2 focus-visible:ring-ring pointer-coarse:after:-inset-4",
                      marker.kind === "error"
                        ? "rotate-45 rounded-[1px] bg-destructive"
                        : marker.kind === "outcome"
                          ? "rounded-[1px] bg-positive"
                          : "rounded-full bg-link",
                    )}
                    style={{ left: `${pctOf(marker.atMs)}%` }}
                  />
                ))}
                {cursorPct !== null ? (
                  <span
                    aria-hidden
                    className="pointer-events-none absolute inset-y-0 w-px bg-urgency"
                    style={{ left: `${cursorPct}%` }}
                  />
                ) : null}
              </div>
              <span className="text-right font-mono text-2xs text-muted-foreground tabular-nums">
                {formatCount(markers.length)}
              </span>
            </div>
          ) : null}
          {!compact || children.length > 0 ? (
            <WaterfallLegend childrenPresent={children.length > 0} />
          ) : null}
        </div>
      ) : (
        <p className="text-sm text-muted-foreground">
          No phase timing recorded for this Run yet.
        </p>
      )}
    </div>
  );
}

function WaterfallLegend({ childrenPresent }: { childrenPresent: boolean }) {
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
      {childrenPresent ? (
        <>
          <span className="inline-flex items-center gap-1">
            <span aria-hidden className={cn(swatch, "bg-chart-4")} /> Step
            elapsed, including pauses
          </span>
          <span className="inline-flex items-center gap-1">
            <span aria-hidden className={cn(swatch, "bg-chart-6")} /> Public
            operation
          </span>
        </>
      ) : null}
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
