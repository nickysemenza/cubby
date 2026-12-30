import { cn } from "cn";
import type { ReactNode } from "react";

import { CHART_PALETTE_VARS } from "~/lib/chart-theme";

interface TrackTimelineLane {
  id: string;
  label: string;
  /** CSS color token; defaults to the Rich Orchard `--chart-1..6` sequence. */
  color?: string;
}

interface TrackTimelineEvent {
  id: string;
  lane: string;
  title: ReactNode;
  /** Quiet right-aligned timestamp (e.g. `"12m"`, `"2h"`). */
  timestamp?: ReactNode;
  /** Optional trailing avatar orb or status glyph. */
  trailing?: ReactNode;
  /** Optional lane ids that merge into this event's lane at this row. */
  mergesFrom?: readonly string[];
  onSelect?: () => void;
}

export interface TrackTimelineProps {
  lanes: readonly TrackTimelineLane[];
  events: readonly TrackTimelineEvent[];
  title?: ReactNode;
  subtitle?: ReactNode;
  ariaLabel?: string;
  className?: string;
}

const ROW_HEIGHT = 28;
const LANE_SPACING = 12;
const LANE_OFFSET = 8;

/**
 * Multi-stream color-coded vertical track timeline for household activity,
 * capture pipelines, and reconciliation histories. Draws clean SVG lane lines,
 * dot nodes, and smooth merge curves without external graph dependencies.
 */
export function TrackTimeline({
  lanes,
  events,
  title,
  subtitle,
  ariaLabel = "Activity timeline",
  className,
}: TrackTimelineProps) {
  const laneMeta = lanes.map((lane, index) => ({
    ...lane,
    x: LANE_OFFSET + index * LANE_SPACING,
    color:
      lane.color ??
      CHART_PALETTE_VARS[index % CHART_PALETTE_VARS.length] ??
      "var(--chart-1)",
  }));
  const laneById = new Map(laneMeta.map((lane) => [lane.id, lane]));
  const trackWidth = Math.max(
    24,
    LANE_OFFSET * 2 + (lanes.length - 1) * LANE_SPACING,
  );

  // Determine first and last row each lane appears on so vertical lines only span active intervals.
  const firstSeen = new Map<string, number>();
  const lastSeen = new Map<string, number>();
  events.forEach((event, rowIndex) => {
    for (const id of [event.lane, ...(event.mergesFrom ?? [])]) {
      if (!firstSeen.has(id)) firstSeen.set(id, rowIndex);
      lastSeen.set(id, rowIndex);
    }
  });

  return (
    <div
      data-slot="track-timeline"
      className={cn("flex min-w-0 flex-col gap-2.5", className)}
    >
      {title != null || subtitle != null || laneMeta.length > 0 ? (
        <div className="flex min-w-0 flex-wrap items-start justify-between gap-x-3 gap-y-1.5">
          <div className="min-w-0">
            {subtitle != null ? (
              <div className="text-xs text-muted-foreground">{subtitle}</div>
            ) : null}
            {title != null ? (
              <h3 className="text-sm font-semibold tracking-[-0.015em] text-foreground-strong">
                {title}
              </h3>
            ) : null}
          </div>
          {laneMeta.length > 0 ? (
            <ul
              aria-label="Streams"
              className="flex min-w-0 flex-wrap justify-end gap-x-2.5 gap-y-0.5 text-2xs text-muted-foreground"
            >
              {laneMeta.map((lane) => (
                <li key={lane.id} className="inline-flex items-center gap-1">
                  <span
                    aria-hidden="true"
                    className="inline-block size-2 rounded-full"
                    style={{ backgroundColor: lane.color }}
                  />
                  <span>{lane.label}</span>
                </li>
              ))}
            </ul>
          ) : null}
        </div>
      ) : null}

      <ol aria-label={ariaLabel} className="flex min-w-0 flex-col">
        {events.map((event, rowIndex) => {
          const activeLane = laneById.get(event.lane);
          const midY = ROW_HEIGHT / 2;
          const merges = (event.mergesFrom ?? [])
            .map((id) => laneById.get(id))
            .filter((lane): lane is NonNullable<typeof lane> => lane != null);

          const rowContent = (
            <>
              <svg
                aria-hidden="true"
                width={trackWidth}
                viewBox={`0 0 ${trackWidth} ${ROW_HEIGHT}`}
                preserveAspectRatio="none"
                className="h-7 shrink-0 overflow-visible"
              >
                {laneMeta.map((lane) => {
                  const start = firstSeen.get(lane.id);
                  const end = lastSeen.get(lane.id);
                  if (start === undefined || end === undefined) return null;
                  if (rowIndex < start || rowIndex > end) return null;
                  const isMergedHere = merges.some((m) => m.id === lane.id);
                  if (isMergedHere) return null;
                  const y1 = rowIndex === start ? midY : 0;
                  const y2 = rowIndex === end ? midY : ROW_HEIGHT;
                  return (
                    <line
                      key={lane.id}
                      x1={lane.x}
                      y1={y1}
                      x2={lane.x}
                      y2={y2}
                      stroke={lane.color}
                      strokeWidth={2}
                      strokeLinecap="round"
                    />
                  );
                })}
                {activeLane
                  ? merges.map((source) => (
                      <path
                        key={source.id}
                        d={`M ${source.x} 0 C ${source.x} ${midY * 0.85}, ${activeLane.x} ${midY * 0.6}, ${activeLane.x} ${midY}`}
                        fill="none"
                        stroke={source.color}
                        strokeWidth={2}
                      />
                    ))
                  : null}
                {activeLane ? (
                  <circle
                    cx={activeLane.x}
                    cy={midY}
                    r={4}
                    fill={activeLane.color}
                    stroke="var(--card)"
                    strokeWidth={1.5}
                  />
                ) : null}
              </svg>
              <span className="min-w-0 flex-1 truncate text-sm text-foreground">
                {event.title}
                <span className="sr-only">
                  {activeLane ? ` · ${activeLane.label}` : " · Unknown stream"}
                  {activeLane && merges.length > 0
                    ? ` · Merges from ${merges.map((lane) => lane.label).join(", ")}`
                    : null}
                </span>
              </span>
              {event.timestamp != null ? (
                <span className="shrink-0 font-mono text-xs text-muted-foreground tabular-nums">
                  {event.timestamp}
                </span>
              ) : null}
              {event.trailing != null ? (
                <span className="flex shrink-0 items-center">
                  {event.trailing}
                </span>
              ) : null}
            </>
          );

          return (
            <li key={event.id} className="min-w-0">
              {event.onSelect ? (
                <button
                  type="button"
                  onClick={event.onSelect}
                  className="flex h-7 w-full min-w-0 items-center gap-2.5 rounded-inner-control px-1 text-left transition-colors hover:bg-fill-1 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none focus-visible:ring-inset"
                >
                  {rowContent}
                </button>
              ) : (
                <div className="flex h-7 min-w-0 items-center gap-2.5 px-1">
                  {rowContent}
                </div>
              )}
            </li>
          );
        })}
      </ol>
    </div>
  );
}
