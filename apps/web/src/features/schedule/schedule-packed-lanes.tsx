import { stackIntervals } from "@cubby/shared/calendar-layout/layout";
import { cn } from "cn";
import type { CSSProperties, ReactNode } from "react";

import type { ScheduleRow, ScheduleSegment } from "./schedule-grid";

/* oxlint-disable jsx-a11y/prefer-tag-over-role -- Rows keep the grid's flex layout, with a pinned label beside independently scrolling dates. */

const LANE_HEIGHT = 24;
const BLOCK_PADDING = 8;
/** A group's name and its meta line always fit. */
const MIN_BLOCK_HEIGHT = 48;
/** Room a record's name asks for, per character of 12px text. */
const NAME_CHAR_PX = 6.6;
const NAME_MAX_PX = 240;
const MARK_PX = 18;
const GAP_PX = 12;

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
  /** The record's bar, in pixels from the window's start. */
  left: number;
  width: number;
  /** One day and no milestones: a mark and a name, no bar. */
  point: boolean;
  /** The name sits in the bar, after it, or before it when the window ends. */
  name: "inside" | "after" | "before";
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
export function SchedulePackedLanes({
  rows,
  startDay,
  endDay,
  dayWidth,
  labelWidth,
  timelineWidth,
  dayIndex,
  describe,
  rowLabel,
  onRowActivate,
}: SchedulePackedLanesProps) {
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
    const point = first === last && milestones.length === 0;
    const nameWidth =
      Math.min(NAME_MAX_PX, Math.ceil(row.name.length * NAME_CHAR_PX)) +
      (row.mark ? MARK_PX : 0);
    const barEnd = point ? left : left + width;
    const name: Extent["name"] =
      !point && width >= nameWidth + 16
        ? "inside"
        : barEnd + 6 + nameWidth <= timelineWidth
          ? "after"
          : "before";
    const start = name === "before" ? Math.max(0, left - 6 - nameWidth) : left;
    const end = name === "after" ? barEnd + 6 + nameWidth : left + width;
    return {
      row,
      left,
      width,
      point,
      name,
      nameWidth,
      ranges,
      milestones,
      start,
      end: Math.max(end, start + MARK_PX),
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
          className="relative z-0 shrink-0"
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
              onRowActivate={onRowActivate}
            />
          ))}
          {undated.length > 0 && (
            <div
              className="sticky flex flex-wrap items-center gap-x-4 gap-y-1 px-3 pb-2"
              style={{
                left: labelWidth,
                paddingTop: BLOCK_PADDING + lanesHeight,
                maxWidth: `min(${timelineWidth}px, 60rem)`,
              }}
            >
              {undated.map((row) => (
                <PackedName
                  key={row.id}
                  row={row}
                  label={`${row.name}, ${row.noDateLabel ?? "No date"}`}
                  onRowActivate={onRowActivate}
                />
              ))}
            </div>
          )}
        </div>
      </div>
    );
  });
}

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
  onRowActivate,
}: {
  extent: Extent;
  top: number;
  describe: (segment: ScheduleSegment) => string;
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
  const startsOnMilestone = extent.milestones.some(
    (milestone) => milestone.left - extent.left < 16,
  );
  const nameStyle: CSSProperties =
    extent.name === "inside"
      ? {
          // Clear of a milestone that sits on the bar's first day.
          left: extent.left + (startsOnMilestone ? 18 : 6),
          maxWidth: extent.width - (startsOnMilestone ? 24 : 12),
        }
      : extent.name === "after"
        ? {
            left: (extent.point ? extent.left : extent.left + extent.width) + 4,
            maxWidth: extent.nameWidth + 4,
          }
        : {
            left: extent.start,
            width: extent.left - 4 - extent.start,
            justifyContent: "flex-end",
          };
  return (
    <>
      {!extent.point &&
        extent.ranges.map(({ segment, left, width }) => {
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
                top: top + 2,
                height: LANE_HEIGHT - 6,
                ...(segment.variant === "reference"
                  ? { borderColor: color }
                  : {
                      backgroundColor: `color-mix(in oklab, ${color} 14%, var(--card))`,
                      boxShadow: `inset 0 0 0 1px color-mix(in oklab, ${color} 36%, transparent)`,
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
          className="absolute z-[1] size-2 -translate-x-1/2 rotate-45 border bg-card"
          style={{
            left,
            top: top + LANE_HEIGHT / 2 - 5,
            borderColor: segment.color ?? "var(--chart-1)",
            backgroundColor: segment.color ?? "var(--chart-1)",
          }}
        />
      ))}
      <PackedName
        row={row}
        label={label}
        onRowActivate={onRowActivate}
        className="absolute z-[2] px-1"
        style={{ ...nameStyle, top: top + 1, height: LANE_HEIGHT - 4 }}
      />
    </>
  );
}
