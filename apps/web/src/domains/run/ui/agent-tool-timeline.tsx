import type {
  AgentConversationMessage,
  AgentConversationPart,
} from "@cubby/schemas/agent-conversation";
import { cn } from "cn";
import { useMemo, useRef, useState } from "react";

import { formatDuration } from "~/lib/format-duration";
import { formatCount } from "~/lib/number-format";
import { Button } from "~/ui/primitives/button";

import {
  toolSummary,
  traceTool,
  type ToolCategory,
} from "./agent-tool-renderers";

type ToolPart = Extract<AgentConversationPart, { type: "tool" }>;

type ToolTimelineBucket = "read_script" | "browser" | "write" | "error";

export interface ToolTimelineSpan {
  toolCallId: string;
  messageId: string;
  eventId: string;
  actionName: string;
  headline: string;
  summary: string | null;
  bucket: ToolTimelineBucket;
  startMs: number;
  endMs: number;
  offsetMs: number;
  durationMs: number;
  lane: number;
  leftPct: number;
  widthPct: number;
  open: boolean;
  needsAttention: boolean;
  failed: boolean;
}

interface ToolTimelineTick {
  offsetMs: number;
  label: string;
  /** Intermediate quarter ticks hide on narrow containers to prevent collisions. */
  minor: boolean;
}

interface ToolTimelineModel {
  originMs: number;
  endMs: number;
  totalSpanMs: number;
  lanes: number;
  spans: ToolTimelineSpan[];
  unmeasuredCount: number;
  longest: ToolTimelineSpan | null;
  bucketsPresent: ToolTimelineBucket[];
  ticks: ToolTimelineTick[];
}

const BUCKET_ORDER: readonly ToolTimelineBucket[] = [
  "read_script",
  "browser",
  "write",
  "error",
];

const ERROR_STRIPE_STYLE = {
  backgroundImage:
    "repeating-linear-gradient(135deg, transparent 0 3px, color-mix(in srgb, var(--background) 38%, transparent) 3px 6px)",
} as const;

const BUCKET_META: Record<
  ToolTimelineBucket,
  { label: string; fillClass: string; textClass: string; striped?: boolean }
> = {
  read_script: {
    label: "Read & script",
    fillClass: "bg-chart-1",
    textClass: "text-chart-1",
  },
  browser: {
    label: "Browser",
    fillClass: "bg-chart-3",
    textClass: "text-chart-3",
  },
  write: {
    label: "Writes & updates",
    fillClass: "bg-chart-2",
    textClass: "text-chart-2",
  },
  error: {
    label: "Needs attention",
    fillClass: "bg-destructive",
    textClass: "text-destructive",
    striped: true,
  },
};

/** Stable DOM anchor ID for an exact tool call inside `AgentTranscript`. */
export function traceToolEventId(toolCallId: string): string {
  return `trace-tool-${toolCallId}`;
}

/** Stable DOM anchor ID for a message row inside `AgentTranscript`. */
export function traceMessageEventId(messageId: string): string {
  return `trace-msg-${messageId}`;
}

/** Parses an ISO timestamp string strictly; returns `null` when missing or invalid. */
export function parseTimestampMs(iso: string | undefined): number | null {
  if (!iso) return null;
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) ? parsed : null;
}

/**
 * Resolves the `0s` timeline origin without guessing: uses `runStartedAtMs`
 * when provided (clamped if an event starts slightly earlier due to clock
 * skew), otherwise the earliest recorded timestamp across `messages`.
 */
export function resolveTimelineOriginMs(
  messages: readonly AgentConversationMessage[],
  runStartedAtMs?: number,
): number | null {
  let earliest: number | null = null;
  const consider = (ms: number | null) => {
    if (ms === null) return;
    earliest = earliest === null ? ms : Math.min(earliest, ms);
  };

  for (const message of messages) {
    consider(parseTimestampMs(message.createdAt));
    for (const part of message.parts) {
      if (part.type === "tool" || part.type === "reasoning") {
        consider(parseTimestampMs(part.startedAt));
      }
    }
  }

  if (runStartedAtMs !== undefined && Number.isFinite(runStartedAtMs)) {
    return earliest !== null
      ? Math.min(runStartedAtMs, earliest)
      : runStartedAtMs;
  }
  return earliest;
}

/** Formats a non-negative offset or axis tick (`0s`, `350ms`, `11.2s`, `1m 11s`, `1m 46.5s`). */
export function formatAxisTime(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "0s";
  if (ms < 1_000) return `${formatCount(Math.round(ms))}ms`;
  const totalTenths = Math.round(ms / 100);
  const totalSeconds = totalTenths / 10;
  if (totalSeconds < 60) return `${formatCount(totalSeconds, 1)}s`;
  const minutes = Math.floor(totalTenths / 600);
  const remSeconds = (totalTenths % 600) / 10;
  if (minutes < 60) {
    return remSeconds === 0
      ? `${formatCount(minutes)}m`
      : `${formatCount(minutes)}m ${formatCount(remSeconds, 1)}s`;
  }
  const hours = Math.floor(minutes / 60);
  const remMinutes = minutes % 60;
  return remMinutes === 0
    ? `${formatCount(hours)}h`
    : `${formatCount(hours)}h ${formatCount(remMinutes)}m`;
}

/** Formats a recorded event offset relative to the timeline origin (`+0s`, `+11.2s`, `+2m 22s`). */
export function formatRelativeOffset(offsetMs: number): string {
  return `+${formatAxisTime(Math.max(0, offsetMs))}`;
}

function bucketForTool(
  category: ToolCategory,
  needsAttention: boolean,
): ToolTimelineBucket {
  if (needsAttention) return "error";
  if (category === "browser") return "browser";
  if (category === "write" || category === "photo") return "write";
  return "read_script";
}

interface RawMeasuredSpan {
  part: ToolPart;
  messageId: string;
  startMs: number;
  endMs: number;
  durationMs: number;
  open: boolean;
}

/**
 * Builds a true-scale tool timing model strictly from recorded `startedAt` and
 * `durationMs` fields (plus live `now` only for actively running calls with a
 * recorded `startedAt`). Never fabricates or guesses missing timestamps.
 */
export function buildToolTimeline(
  messages: readonly AgentConversationMessage[],
  {
    runStartedAtMs,
    live = false,
    now,
  }: {
    runStartedAtMs?: number;
    live?: boolean;
    now?: number;
  } = {},
): ToolTimelineModel | null {
  const originMs = resolveTimelineOriginMs(messages, runStartedAtMs);
  if (originMs === null) return null;

  const rawSpans: RawMeasuredSpan[] = [];
  let unmeasuredCount = 0;
  let maxEndMs = originMs;

  for (const message of messages) {
    const createdMs = parseTimestampMs(message.createdAt);
    if (createdMs !== null && createdMs > maxEndMs) {
      maxEndMs = createdMs;
    }

    for (const part of message.parts) {
      if (part.type !== "tool") continue;
      const startMs = parseTimestampMs(part.startedAt);
      if (startMs === null) {
        unmeasuredCount += 1;
        continue;
      }

      if (
        part.durationMs !== undefined &&
        Number.isFinite(part.durationMs) &&
        part.durationMs >= 0
      ) {
        const endMs = startMs + part.durationMs;
        if (endMs > maxEndMs) maxEndMs = endMs;
        rawSpans.push({
          part,
          messageId: message.id,
          startMs,
          endMs,
          durationMs: part.durationMs,
          open: false,
        });
        continue;
      }

      if (
        live &&
        part.state === "input-available" &&
        now !== undefined &&
        Number.isFinite(now)
      ) {
        const endMs = Math.max(startMs, now);
        if (endMs > maxEndMs) maxEndMs = endMs;
        rawSpans.push({
          part,
          messageId: message.id,
          startMs,
          endMs,
          durationMs: endMs - startMs,
          open: true,
        });
        continue;
      }

      unmeasuredCount += 1;
    }
  }

  if (rawSpans.length === 0) return null;

  if (live && now !== undefined && Number.isFinite(now) && now > maxEndMs) {
    maxEndMs = now;
  }

  const totalSpanMs = Math.max(1, maxEndMs - originMs);
  const seenBuckets = new Set<ToolTimelineBucket>();

  // Keep concurrent calls individually reachable, including short calls
  // whose visible mark needs a minimum width on a narrow record.
  const laneEnds: number[] = [];
  rawSpans.sort((a, b) => a.startMs - b.startMs);
  const spans: ToolTimelineSpan[] = rawSpans.map((raw) => {
    const traced = traceTool(raw.part, live);
    const bucket = bucketForTool(
      traced.presentation.category,
      traced.needsAttention,
    );
    seenBuckets.add(bucket);
    const offsetMs = Math.max(0, raw.startMs - originMs);
    const leftPct = Math.max(0, Math.min(100, (offsetMs / totalSpanMs) * 100));
    const widthPct = Math.max(
      0,
      Math.min(100 - leftPct, (raw.durationMs / totalSpanMs) * 100),
    );
    const free = laneEnds.findIndex((end) => end <= leftPct);
    const lane = free < 0 ? laneEnds.length : free;
    laneEnds[lane] = leftPct + Math.max(widthPct, 1);
    return {
      lane,
      toolCallId: raw.part.toolCallId,
      messageId: raw.messageId,
      eventId: traceToolEventId(raw.part.toolCallId),
      actionName: traced.call.name,
      headline: traced.headline,
      summary: toolSummary(traced.call),
      bucket,
      startMs: raw.startMs,
      endMs: raw.endMs,
      offsetMs,
      durationMs: raw.durationMs,
      leftPct,
      widthPct,
      open: raw.open,
      needsAttention: traced.needsAttention,
      failed: traced.failed,
    };
  });

  const completed = spans.filter((span) => !span.open);
  const longestPool = completed.length > 0 ? completed : spans;
  let longest: ToolTimelineSpan | null = null;
  for (const span of longestPool) {
    if (longest === null || span.durationMs > longest.durationMs) {
      longest = span;
    }
  }

  const bucketsPresent = BUCKET_ORDER.filter((bucket) =>
    seenBuckets.has(bucket),
  );

  const ticks: ToolTimelineTick[] = [0, 0.25, 0.5, 0.75, 1].map(
    (fraction, index) => {
      const offsetMs = totalSpanMs * fraction;
      return {
        offsetMs,
        label: fraction === 0 ? "0s" : formatAxisTime(offsetMs),
        minor: index === 1 || index === 3,
      };
    },
  );

  return {
    originMs,
    endMs: maxEndMs,
    totalSpanMs,
    lanes: laneEnds.length,
    spans,
    unmeasuredCount,
    longest,
    bucketsPresent,
    ticks,
  };
}

function spanAccessibleLabel(span: ToolTimelineSpan): string {
  const name = span.summary
    ? `${span.headline}: ${span.summary}`
    : span.headline;
  const duration = span.open
    ? `${formatDuration(span.durationMs)} and running`
    : formatDuration(span.durationMs);
  return [
    name,
    `at ${formatRelativeOffset(span.offsetMs)}`,
    `duration ${duration}`,
    span.needsAttention ? "needs attention" : null,
  ]
    .filter(Boolean)
    .join(", ");
}

function spanTooltip(span: ToolTimelineSpan): string {
  return [
    span.headline,
    span.summary,
    formatRelativeOffset(span.offsetMs),
    span.open
      ? `${formatDuration(span.durationMs)} (running)`
      : formatDuration(span.durationMs),
  ]
    .filter(Boolean)
    .join(" · ");
}

/**
 * Accessible, true-scale tool timing overview placed above the trace in the
 * Run console (or mounted directly in a `RecordWorkspace` band). Every bar
 * uses real recorded `startedAt` and `durationMs` and jumps to its exact tool
 * event in the trace.
 */
export function AgentToolTimeline({
  messages,
  runStartedAtMs,
  live = false,
  now,
  activeToolCallId,
  onSelectEvent,
  className,
}: {
  messages: readonly AgentConversationMessage[];
  runStartedAtMs?: number;
  live?: boolean;
  now?: number;
  activeToolCallId?: string | null;
  onSelectEvent?: (span: ToolTimelineSpan) => void;
  className?: string;
}) {
  const [focusedIndex, setFocusedIndex] = useState(0);
  const buttonRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const model = useMemo(
    () => buildToolTimeline(messages, { runStartedAtMs, live, now }),
    [messages, runStartedAtMs, live, now],
  );

  if (!model) return null;

  const focusIndex = (index: number) => {
    const clamped = Math.max(0, Math.min(model.spans.length - 1, index));
    buttonRefs.current[clamped]?.focus();
  };

  return (
    <section
      aria-label="Tool time"
      data-testid="agent-tool-timeline"
      className={cn("@container/timeline grid min-w-0 gap-1.5", className)}
    >
      <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 text-xs">
        <div
          className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1"
          aria-label="Tool timing categories"
        >
          {model.bucketsPresent.map((bucket) => {
            const meta = BUCKET_META[bucket];
            return (
              <span
                key={bucket}
                className={cn(
                  "inline-flex items-center gap-1.5 font-medium",
                  meta.textClass,
                )}
              >
                <span
                  aria-hidden="true"
                  style={meta.striped ? ERROR_STRIPE_STYLE : undefined}
                  className={cn(
                    "inline-block size-2.5 shrink-0 rounded-[2px]",
                    meta.fillClass,
                  )}
                />
                {meta.label}
              </span>
            );
          })}
          {model.unmeasuredCount > 0 ? (
            <span className="text-2xs text-muted-foreground tabular-nums">
              {formatCount(model.unmeasuredCount)}{" "}
              {model.unmeasuredCount === 1 ? "call" : "calls"} without recorded
              timing
            </span>
          ) : null}
        </div>
        {model.longest ? (
          <Button
            type="button"
            variant="link"
            size="xs"
            onClick={() => onSelectEvent?.(model.longest!)}
            className="ml-auto shrink-0 px-0 tabular-nums"
          >
            Longest call · {formatDuration(model.longest.durationMs)}
          </Button>
        ) : null}
      </div>

      <div
        role="toolbar"
        aria-label="Tool calls by elapsed run time"
        style={{ height: model.lanes * 24 + 2 }}
        className="relative max-h-32 min-w-0 overflow-x-hidden overflow-y-auto overscroll-contain rounded-[2px] border border-border/70 bg-fill-1"
      >
        {[25, 50, 75].map((pct) => (
          <span
            key={pct}
            aria-hidden="true"
            className="pointer-events-none absolute inset-y-0 w-px bg-border/80"
            style={{ left: `${pct}%` }}
          />
        ))}
        {model.spans.map((span, index) => {
          const meta = BUCKET_META[span.bucket];
          const isActive = activeToolCallId === span.toolCallId;
          return (
            <button
              key={span.toolCallId}
              ref={(node) => {
                buttonRefs.current[index] = node;
              }}
              type="button"
              tabIndex={
                index === Math.min(focusedIndex, model.spans.length - 1)
                  ? 0
                  : -1
              }
              onFocus={() => setFocusedIndex(index)}
              aria-current={isActive || undefined}
              data-tool-call-id={span.toolCallId}
              data-bucket={span.bucket}
              data-active={isActive ? "true" : undefined}
              aria-label={spanAccessibleLabel(span)}
              title={spanTooltip(span)}
              onClick={() => onSelectEvent?.(span)}
              onKeyDown={(event) => {
                if (event.key === "ArrowRight") {
                  event.preventDefault();
                  focusIndex(index + 1);
                } else if (event.key === "ArrowLeft") {
                  event.preventDefault();
                  focusIndex(index - 1);
                } else if (event.key === "Home") {
                  event.preventDefault();
                  focusIndex(0);
                } else if (event.key === "End") {
                  event.preventDefault();
                  focusIndex(model.spans.length - 1);
                }
              }}
              style={{
                top: span.lane * 24,
                left: `min(${span.leftPct}%, calc(100% - 3px))`,
                width: `${span.widthPct}%`,
                ...(meta.striped ? ERROR_STRIPE_STYLE : undefined),
              }}
              className={cn(
                "absolute h-6 min-w-[3px] cursor-pointer rounded-[1px] transition-opacity focus-visible:z-20 focus-visible:outline-2 focus-visible:outline-offset-[-1px] focus-visible:outline-foreground [@media(hover:hover)]:hover:z-10 [@media(hover:hover)]:hover:outline-2 [@media(hover:hover)]:hover:outline-offset-[-1px] [@media(hover:hover)]:hover:outline-foreground",
                meta.fillClass,
                span.open &&
                  "border-r border-dashed border-foreground/70 opacity-85",
                isActive &&
                  "z-20 outline-2 outline-offset-[-1px] outline-foreground",
              )}
            />
          );
        })}
      </div>

      {model.lanes > 5 ? (
        <p className="text-2xs text-muted-foreground tabular-nums">
          {formatCount(model.lanes)} concurrent lanes — scroll timeline to see
          all.
        </p>
      ) : null}

      <div
        aria-hidden="true"
        className="flex min-w-0 items-center justify-between font-mono text-2xs text-muted-foreground tabular-nums"
      >
        {model.ticks.map((tick, index) => (
          <span
            key={`${tick.offsetMs}-${tick.minor ? "minor" : "major"}`}
            className={cn(
              tick.minor && "hidden @[380px]/timeline:inline",
              index === model.ticks.length - 1 && live && "text-foreground",
            )}
          >
            {index === model.ticks.length - 1 && live
              ? `Now · ${tick.label}`
              : tick.label}
          </span>
        ))}
      </div>
    </section>
  );
}
