import { stackIntervals } from "@cubby/schemas/values/calendar-layout/layout";
import { cn } from "cn";
import { memo, type CSSProperties, type ReactNode } from "react";

import type { ScheduleRow, ScheduleSegment } from "./schedule-grid";

/* oxlint-disable jsx-a11y/prefer-tag-over-role -- Rows keep the grid's flex layout, with a pinned label beside independently scrolling dates. */

const LANE_HEIGHT = 30;
const BLOCK_PADDING = 8;
/** A group's name and its meta line always fit. */
const MIN_BLOCK_HEIGHT = 48;
/** Room a record's name asks for, per character of 12px text. */
const NAME_CHAR_PX = 7;
const NAME_MAX_PX = 240;
const MARK_PX = 18;
const GAP_PX = 8;
const LABEL_GAP = 4;

type Block = { group: ScheduleRow | null; records: ScheduleRow[] };

/** Each group row with the records under it; records before any group stand alone. */
function blocksOf(rows: readonly ScheduleRow[]): Block[] {
  const blocks: Block[] = [];
  for (const row of rows) {
    if (row.group) blocks.push({ group: row, records: [] });
    else {
      const last = blocks.at(-1);
      if (last) last.records.push(row);
      else blocks.push({ group: null, records: [row] });
    }
  }
  return blocks;
}

type Extent = {
  row: ScheduleRow;
  nameLeft: number;
  nameWidth: number;
  ranges: { segment: ScheduleSegment; left: number; width: number }[];
  milestones: { segment: ScheduleSegment; left: number }[];
  start: number;
  end: number;
};

interface SchedulePackedLanesProps {
  rows: readonly ScheduleRow[];
  startDay: number;
  endDay: number;
  dayWidth: number;
  labelWidth: number;
  timelineWidth: number;
  dateAreaWidth?: number;
  dayIndex: (date: string) => number | null;
  describe: (segment: ScheduleSegment) => string;
  rowLabel: (row: ScheduleRow) => ReactNode;
  onRowActivate?: (row: ScheduleRow) => void;
}

/**
 * The schedule with one tall row per group: its records pack into as few
 * lanes as their dates allow, each a bar or a mark with its name beside it,
 * so a project or a garden bed reads as one band of work. Records with no
 * date list under their group's lanes.
 */
export const SchedulePackedLanes = memo(function SchedulePackedLanes({
  rows,
  startDay,
  endDay,
  dayWidth,
  labelWidth,
  timelineWidth,
  dateAreaWidth,
  dayIndex,
  describe,
  rowLabel,
  onRowActivate,
}: SchedulePackedLanesProps) {
  const markSize = Math.min(8, dayWidth / Math.SQRT2);
  const extentOf = (row: ScheduleRow): Extent | null => {
    const ranges: Extent["ranges"] = [];
    const milestones: Extent["milestones"] = [];
    let first = Number.POSITIVE_INFINITY;
    let last = Number.NEGATIVE_INFINITY;
    for (const segment of row.segments) {
      const from = dayIndex(segment.startDate);
      const to = dayIndex(segment.endDate ?? segment.startDate);
      if (from == null || to == null || to < from) continue;
      if (to < startDay || from > endDay) continue;
      const clippedFrom = Math.max(from, startDay);
      const clippedTo = Math.min(to, endDay);
      first = Math.min(first, clippedFrom);
      last = Math.max(last, clippedTo);
      if (segment.variant === "milestone")
        milestones.push({
          segment,
          left: (clippedFrom - startDay + 0.5) * dayWidth,
        });
      else
        ranges.push({
          segment,
          left: (clippedFrom - startDay) * dayWidth,
          width: (clippedTo - clippedFrom + 1) * dayWidth,
        });
    }
    if (!Number.isFinite(first)) return null;
    const left = (first - startDay) * dayWidth;
    const width = (last - first + 1) * dayWidth;
    const preferredWidth =
      Math.min(NAME_MAX_PX, Math.ceil(row.name.length * NAME_CHAR_PX)) +
      (row.mark ? MARK_PX : 0) +
      8;
    const right = left + width;
    const before = Math.max(0, left - LABEL_GAP);
    const after = Math.max(0, timelineWidth - right - LABEL_GAP);
    const inside = width;
    // Prefer the bar, then the reading direction. If the full label won't
    // fit anywhere, keep the largest usable piece on one side of the dates.
    const largest = Math.max(inside, after, before);
    const available =
      inside >= preferredWidth
        ? inside
        : after >= preferredWidth
          ? after
          : largest;
    const nameWidth = Math.min(preferredWidth, available);
    const nameLeft =
      available === inside
        ? left
        : available === after
          ? right + LABEL_GAP
          : before - nameWidth;
    return {
      row,
      nameLeft,
      nameWidth,
      ranges,
      milestones,
      start: Math.min(left, nameLeft),
      end: Math.max(right, nameLeft + nameWidth),
    };
  };

  return blocksOf(rows).map(({ group, records }, blockIndex) => {
    const dated = records.flatMap((row) => {
      const extent = extentOf(row);
      return extent ? [extent] : [];
    });
    const undated = records.filter((row) => row.segments.length === 0);
    const stacked = stackIntervals(
      dated.map((extent) => ({
        id: extent.row.id,
        start: extent.start,
        end: extent.end + GAP_PX,
      })),
    );
    const lanesHeight = stacked.lanes * LANE_HEIGHT;
    const height = Math.max(
      MIN_BLOCK_HEIGHT,
      lanesHeight + BLOCK_PADDING * 2 + (undated.length > 0 ? LANE_HEIGHT : 0),
    );
    const name = group?.name ?? "Schedule";
    return (
      <div
        key={group?.id ?? `block-${blockIndex}`}
        role="row"
        aria-label={`${name}${group?.meta ? `, ${group.meta}` : ""}`}
        className="relative flex border-b border-border/70 text-sm/5"
        style={{ minHeight: height }}
      >
        <div
          className="sticky left-0 z-20 flex shrink-0 flex-col justify-start gap-0.5 border-r border-border bg-card px-3 py-2"
          style={{ width: labelWidth }}
          role="rowheader"
        >
          <span className="min-w-0 truncate font-semibold [&_a]:max-w-full">
            {group ? rowLabel(group) : name}
          </span>
          {group?.meta && (
            <span className="truncate font-mono text-2xs text-muted-foreground tabular-nums">
              {group.meta}
            </span>
          )}
        </div>
        <div
          className="relative z-0 min-w-0 shrink-0"
          style={{ width: timelineWidth }}
          role="gridcell"
        >
          {dated.map((extent, index) => (
            <PackedRecord
              key={extent.row.id}
              extent={extent}
              top={
                BLOCK_PADDING + (stacked.placed[index]?.lane ?? 0) * LANE_HEIGHT
              }
              describe={describe}
              dayWidth={dayWidth}
              markSize={markSize}
              onRowActivate={onRowActivate}
            />
          ))}
          {undated.length > 0 && (
            <div
              className="sticky flex flex-wrap items-center gap-x-4 gap-y-1 px-3 pb-2"
              style={{
                left: labelWidth,
                paddingTop: BLOCK_PADDING + lanesHeight,
                width:
                  dateAreaWidth && dateAreaWidth > 0
                    ? Math.min(dateAreaWidth, timelineWidth)
                    : `min(${timelineWidth}px, 60rem)`,
              }}
            >
              {undated.map((row) => (
                <PackedName
                  key={row.id}
                  row={row}
                  label={`${row.name}, ${row.noDateLabel ?? "No date"}`}
                  className="max-w-full"
                  onRowActivate={onRowActivate}
                />
              ))}
            </div>
          )}
        </div>
      </div>
    );
  });
});

const TONE = {
  muted: "text-muted-foreground",
  late: "font-semibold text-urgency",
} as const;

/** A record's mark and name: a button when the host opens records. */
function PackedName({
  row,
  label,
  className,
  style,
  onRowActivate,
}: {
  row: ScheduleRow;
  label: string;
  className?: string;
  style?: CSSProperties;
  onRowActivate?: (row: ScheduleRow) => void;
}) {
  const content = (
    <>
      {row.mark}
      <span className="min-w-0 truncate">{row.name}</span>
    </>
  );
  const shared = cn(
    "flex min-w-0 items-center gap-1.5 rounded-chip text-xs whitespace-nowrap [&_svg]:size-3.5 [&_svg]:shrink-0",
    row.tone ? TONE[row.tone] : "text-foreground",
    className,
  );
  return onRowActivate ? (
    <button
      type="button"
      title={label}
      aria-label={label}
      onClick={() => onRowActivate(row)}
      className={cn(
        shared,
        "cursor-pointer hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none",
      )}
      style={style}
    >
      {content}
    </button>
  ) : (
    <span
      role="img"
      title={label}
      aria-label={label}
      className={shared}
      style={style}
    >
      {content}
    </span>
  );
}

function PackedRecord({
  extent,
  top,
  describe,
  dayWidth,
  markSize,
  onRowActivate,
}: {
  extent: Extent;
  top: number;
  describe: (segment: ScheduleSegment) => string;
  dayWidth: number;
  markSize: number;
  onRowActivate?: (row: ScheduleRow) => void;
}) {
  const { row } = extent;
  const label = [
    row.name,
    row.meta,
    ...row.segments.map((segment) => describe(segment)),
  ]
    .filter(Boolean)
    .join(", ");
  const markCenter = top + 23;
  return (
    <>
      {extent.ranges.map(({ segment, left, width }) => {
        const color = segment.color ?? "var(--chart-1)";
        return (
          <span
            key={segment.id}
            aria-hidden
            className={cn(
              "absolute rounded-chip",
              segment.variant === "reference" && "border border-dashed",
            )}
            style={{
              left,
              width,
              top: markCenter - 2,
              height: 4,
              ...(segment.variant === "reference"
                ? { borderColor: color }
                : {
                    backgroundColor:
                      width <= dayWidth
                        ? color
                        : `color-mix(in oklab, ${color} 62%, var(--card))`,
                  }),
            }}
          />
        );
      })}
      {extent.milestones.map(({ segment, left }) => (
        <span
          key={segment.id}
          role="img"
          aria-label={describe(segment)}
          title={describe(segment)}
          className="absolute z-[1] -translate-x-1/2 rotate-45 bg-card"
          style={{
            left,
            top: markCenter - markSize / 2,
            width: markSize,
            height: markSize,
            backgroundColor: segment.color ?? "var(--chart-1)",
          }}
        />
      ))}
      <PackedName
        row={row}
        label={label}
        onRowActivate={onRowActivate}
        className="absolute z-[2] px-1"
        style={{
          left: extent.nameLeft,
          width: extent.nameWidth,
          top,
          height: 18,
        }}
      />
    </>
  );
}
