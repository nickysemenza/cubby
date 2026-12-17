import type { ProgressValue } from "@cubby/schemas/progress";
import type { RunHealth } from "@cubby/schemas/run-health";
import { cn } from "cn";
import type { CSSProperties } from "react";

import { formatDuration } from "~/lib/format-duration";
import { formatCount } from "~/lib/number-format";
import { ProgressMeter } from "~/ui/primitives/progress-meter";

import { clockTime, isHoldCause, waitCauseLabel } from "./run-health-model";
import {
  humanizeKey,
  type RunOverview,
  STEP_PHASE_LABEL,
  type StepSegment,
} from "./run-view-model";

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
  waitUntil,
  now,
  markers,
  cursorMs,
  onSelectTime,
  onSelectMarker,
  compact = false,
}: {
  health: RunHealth;
  overview?: RunOverview | null;
  /** When the open hold lifts, for its lane's trailing text. */
  waitUntil: string | null;
  now: number;
  /** Optional turn/beat markers placed along the shared time axis. */
  markers?: readonly WaterfallMarker[];
  /** Currently locked or hovered timestamp (ms since epoch) for Clock Lock. */
  cursorMs?: number | null;
  onSelectTime?: (atMs: number | null) => void;
  onSelectMarker?: (markerId: string) => void;
  compact?: boolean;
}) {
  const { lanes, start, span } = phaseLanes(health, now);
  const hasRange = Number.isFinite(start) && lanes.length > 0;
  const end = hasRange ? start + span : now;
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
      {lanes.length ? (
        <div className="grid min-w-0 gap-1">
          <div className="grid min-w-0 grid-cols-[minmax(0,9rem)_minmax(4rem,1fr)_auto] items-center gap-x-3 text-2xs text-muted-foreground tabular-nums">
            <span className="font-medium">Phase</span>
            <div className="flex items-center justify-between font-mono">
              <span>0s</span>
              <span>{formatDuration(Math.round(span / 2))}</span>
              <span>
                {liveRun
                  ? `now (${formatDuration(span)})`
                  : formatDuration(span)}
              </span>
            </div>
            <span className="text-right font-mono">Elapsed</span>
          </div>
          <ul aria-label="Run phases" className="grid min-w-0">
            {lanes.map((lane) => (
              <li
                key={lane.phase}
                className={cn(
                  "grid min-w-0 grid-cols-[minmax(0,9rem)_minmax(4rem,1fr)_auto] items-center gap-x-3 border-b border-border text-sm",
                  compact ? "min-h-7 py-0.5" : "min-h-(--table-row-height)",
                )}
              >
                <span
                  className="truncate text-xs font-medium text-foreground"
                  title={lane.phase}
                >
                  {humanizeKey(lane.phase)}
                </span>
                {onSelectTime ? (
                  <div
                    className="relative h-3 min-w-0 cursor-crosshair overflow-hidden rounded-[2px] bg-muted focus-within:ring-2 focus-within:ring-ring"
                    onMouseMove={(event) => {
                      const rect = event.currentTarget.getBoundingClientRect();
                      if (rect.width <= 0) return;
                      const ratio = Math.max(
                        0,
                        Math.min(1, (event.clientX - rect.left) / rect.width),
                      );
                      onSelectTime(start + ratio * span);
                    }}
                  >
                    <input
                      type="range"
                      aria-label={`${humanizeKey(lane.phase)} timeline position`}
                      min={0}
                      max={Math.max(1, Math.round(span))}
                      step={Math.max(100, Math.round(span / 40))}
                      value={
                        cursorMs !== null && cursorMs !== undefined
                          ? Math.round(
                              Math.max(0, Math.min(span, cursorMs - start)),
                            )
                          : 0
                      }
                      onChange={(event) => {
                        onSelectTime(start + Number(event.currentTarget.value));
                      }}
                      className="absolute inset-0 z-10 h-full w-full cursor-crosshair opacity-0"
                    />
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
                    {liveRun && end >= start ? (
                      <span
                        aria-hidden="true"
                        className="pointer-events-none absolute inset-y-0 right-0 w-0.5 bg-running"
                      />
                    ) : null}
                    {cursorPct !== null ? (
                      <span
                        aria-hidden="true"
                        className="pointer-events-none absolute inset-y-0 w-0.5 bg-link"
                        style={{ left: `${cursorPct}%` }}
                      />
                    ) : null}
                  </div>
                ) : (
                  <span
                    aria-hidden="true"
                    className="relative h-3 min-w-0 overflow-hidden rounded-[2px] bg-muted"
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
                    {liveRun && end >= start ? (
                      <span
                        aria-hidden="true"
                        className="pointer-events-none absolute inset-y-0 right-0 w-0.5 bg-running"
                      />
                    ) : null}
                    {cursorPct !== null ? (
                      <span
                        aria-hidden="true"
                        className="pointer-events-none absolute inset-y-0 w-0.5 bg-link"
                        style={{ left: `${cursorPct}%` }}
                      />
                    ) : null}
                  </span>
                )}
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
          {markers && markers.length > 0 && hasRange ? (
            <div className="grid min-w-0 grid-cols-[minmax(0,9rem)_minmax(4rem,1fr)_auto] items-center gap-x-3 pt-0.5">
              <span className="text-2xs text-muted-foreground">
                Agent beats
              </span>
              <div className="relative h-3.5 min-w-0">
                <div
                  aria-hidden="true"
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
                      "absolute top-1/2 size-2 -translate-x-1/2 -translate-y-1/2 rounded-full border border-card transition-transform hover:scale-125 focus-visible:ring-2 focus-visible:ring-ring",
                      marker.kind === "error"
                        ? "bg-destructive"
                        : marker.kind === "outcome"
                          ? "bg-positive"
                          : "bg-link",
                    )}
                    style={{ left: `${pctOf(marker.atMs)}%` }}
                  />
                ))}
                {cursorPct !== null ? (
                  <span
                    aria-hidden="true"
                    className="pointer-events-none absolute inset-y-0 w-0.5 bg-link"
                    style={{ left: `${cursorPct}%` }}
                  />
                ) : null}
              </div>
              <span className="font-mono text-2xs text-muted-foreground tabular-nums">
                {formatCount(markers.length)}
              </span>
            </div>
          ) : null}
          {!compact ? <WaterfallLegend /> : null}
        </div>
      ) : (
        <p className="text-sm text-muted-foreground">
          No phase timing recorded for this Run yet.
        </p>
      )}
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
