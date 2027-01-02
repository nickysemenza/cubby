import { cn } from "cn";
import {
  type CSSProperties,
  type KeyboardEvent,
  type ReactNode,
  useCallback,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";

import { formatInstant } from "~/lib/date-format";
import { useIsMobile } from "~/lib/hooks/use-mobile";
import { householdLocalDate, plainDateDaysBetween } from "~/lib/household-date";
import { RecordList, RecordRow } from "~/ui/domain/record-list";
import { ChevronDownIcon } from "~/ui/icons/chevron-down.gen";
import { ChevronRightIcon } from "~/ui/icons/chevron-right.gen";
import { Description } from "~/ui/primitives/description";

import { SchedulePackedLanes } from "./schedule-packed-lanes";

/* oxlint-disable jsx-a11y/prefer-tag-over-role -- Pinned labels and independently scrolling dates require flex layout; native table layout cannot preserve those regions. */

export interface ScheduleSegment {
  id: string;
  label: string;
  /** Inclusive household calendar dates. */
  startDate: string;
  endDate?: string;
  variant: "range" | "milestone" | "reference";
  color?: string;
}

export interface ScheduleRow {
  id: string;
  name: string;
  depth: number;
  group?: boolean;
  expandable?: boolean;
  expanded?: boolean;
  meta?: string;
  /** Compact rail text; meta remains the complete accessible description. */
  metaShort?: string;
  segments: ScheduleSegment[];
  noDateLabel?: string;
  /** Packed lanes: the glyph before the record's name, such as a task's status. */
  mark?: ReactNode;
  /** Packed lanes: finished work steps back, late work reads as urgent. */
  tone?: "muted" | "late";
}

export interface ScheduleWindow {
  /** Inclusive household calendar dates. */
  startDate: string;
  endDate: string;
}

export type ScheduleScale = "day" | "week" | "month";

interface ScheduleGridProps {
  rows: readonly ScheduleRow[];
  window: ScheduleWindow;
  scale?: ScheduleScale;
  /** Calendar owns the visible range and scale. */
  viewport?: {
    anchorDate: string;
    scale: ScheduleScale;
    onScaleChange: (scale: ScheduleScale) => void;
  };
  /**
   * `rows` (the default) draws one row per record. `packed` draws one tall
   * row per group and packs its records into lanes.
   */
  layout?: "rows" | "packed";
  ariaLabel: string;
  renderLabel?: (row: ScheduleRow) => ReactNode;
  onToggle?: (id: string) => void;
  onRowActivate?: (row: ScheduleRow) => void;
}

const DAY_MS = 86_400_000;
const LABEL_WIDTH = 368;
const ROW_HEIGHT = 32;
const HEADER_HEIGHT = 56;
const SCALE_WIDTH = {
  day: 24,
  week: 12,
  month: 4,
} satisfies Record<ScheduleScale, number>;

const CALENDAR_SCALE = {
  day: { label: "1 month", minDayWidth: 24 },
  week: { label: "3 months", minDayWidth: 8 },
  month: { label: "12 months", minDayWidth: 2.25 },
} satisfies Record<ScheduleScale, { label: string; minDayWidth: number }>;

/** Center a date in the space left after the pinned label column. */
export function scheduleScrollLeft(
  day: number,
  startDay: number,
  dayWidth: number,
  viewportWidth: number,
  timelineWidth: number,
  labelWidth = LABEL_WIDTH,
): number {
  const dateArea = Math.max(0, viewportWidth - labelWidth);
  return Math.max(
    0,
    Math.min(
      (day - startDay + 0.5) * dayWidth - dateArea / 2,
      Math.max(0, labelWidth + timelineWidth - viewportWidth),
    ),
  );
}

/** Date-only arithmetic in UTC avoids browser locale and daylight-saving drift. */
export function scheduleDayIndex(value: string): number | null {
  try {
    return plainDateDaysBetween("1970-01-01", value);
  } catch {
    return null;
  }
}

function dateAt(index: number): Date {
  return new Date(index * DAY_MS);
}

function formatDay(index: number): string {
  return formatInstant(dateAt(index), "monthDay", "UTC");
}

function segmentDescription(
  segment: ScheduleSegment,
  dayLabel: (day: number) => string,
): string {
  const start = scheduleDayIndex(segment.startDate);
  const end = scheduleDayIndex(segment.endDate ?? segment.startDate);
  if (start == null || end == null) return segment.label;
  return `${segment.label}, ${dayLabel(start)}${end === start ? "" : ` to ${dayLabel(end)}`}`;
}

/** Describes segments, caching labels for days inside the visible window. */
function segmentDescriber(startDay: number, endDay: number) {
  const labels = new Map<number, string>();
  const dayLabel = (day: number) => {
    if (day < startDay || day > endDay) return formatDay(day);
    const known = labels.get(day);
    if (known !== undefined) return known;
    const label = formatDay(day);
    labels.set(day, label);
    return label;
  };
  return (segment: ScheduleSegment) => segmentDescription(segment, dayLabel);
}

function defaultScale(span: number): ScheduleScale {
  if (span <= 35) return "day";
  if (span <= 180) return "week";
  return "month";
}

function monthTicks(start: number, end: number) {
  const first = dateAt(start);
  const cursor = new Date(
    Date.UTC(first.getUTCFullYear(), first.getUTCMonth(), 1),
  );
  const ticks: Array<{ day: number; label: string; year: number }> = [];
  while (cursor.getTime() / DAY_MS <= end) {
    const day = cursor.getTime() / DAY_MS;
    ticks.push({
      day,
      label: formatInstant(cursor, "monthShort", "UTC"),
      year: cursor.getUTCFullYear(),
    });
    cursor.setUTCMonth(cursor.getUTCMonth() + 1);
  }
  return ticks;
}

function minorTicks(start: number, end: number, scale: ScheduleScale) {
  const step = scale === "day" ? 1 : 7;
  const ticks: Array<{ day: number; label: string }> = [];
  for (let day = start; day <= end; day += step) {
    ticks.push({
      day,
      label:
        scale === "week" ? formatDay(day) : String(dateAt(day).getUTCDate()),
    });
  }
  return ticks;
}

function isInteractive(target: EventTarget | null): boolean {
  return (
    target instanceof HTMLElement &&
    target.closest("a,button,input,select,textarea") !== null
  );
}

function toggleOnArrow(
  event: KeyboardEvent<HTMLDivElement>,
  row: ScheduleRow | undefined,
  onToggle?: (id: string) => void,
) {
  if (!row?.expandable || !onToggle) return;
  const shouldExpand = event.key === "ArrowRight" && !row.expanded;
  const shouldCollapse = event.key === "ArrowLeft" && row.expanded;
  if (shouldExpand || shouldCollapse) {
    event.preventDefault();
    onToggle(row.id);
  }
}

function onRowKeyDown(
  event: KeyboardEvent<HTMLDivElement>,
  index: number,
  rows: readonly ScheduleRow[],
  refs: { current: Array<HTMLDivElement | null> },
  onToggle?: (id: string) => void,
  onRowActivate?: (row: ScheduleRow) => void,
) {
  if (event.key === "ArrowDown" || event.key === "ArrowUp") {
    event.preventDefault();
    const next = index + (event.key === "ArrowDown" ? 1 : -1);
    refs.current[Math.max(0, Math.min(rows.length - 1, next))]?.focus();
  } else if (event.key === "Home") {
    event.preventDefault();
    refs.current[0]?.focus();
  } else if (event.key === "End") {
    event.preventDefault();
    refs.current[rows.length - 1]?.focus();
  } else if (event.key === "Enter" && !isInteractive(event.target)) {
    onRowActivate?.(rows[index]!);
  } else if (event.key === "ArrowRight" || event.key === "ArrowLeft") {
    toggleOnArrow(event, rows[index], onToggle);
  }
}

/** A read-only schedule surface shared by calendar, project, and garden adapters. */
export function ScheduleGrid({
  rows,
  window,
  scale,
  viewport,
  layout = "rows",
  ariaLabel,
  renderLabel,
  onToggle,
  onRowActivate,
}: ScheduleGridProps) {
  const start = scheduleDayIndex(window.startDate);
  const end = scheduleDayIndex(window.endDate);
  const validWindow = start != null && end != null && end >= start;
  const startDay = start ?? 0;
  const endDay = end ?? -1;
  const span = validWindow ? endDay - startDay + 1 : 0;
  const mobile = useIsMobile();
  const [localScale, setLocalScale] = useState<ScheduleScale | null>(null);
  const activeScale =
    viewport?.scale ?? localScale ?? scale ?? defaultScale(span);
  const [viewportWidth, setViewportWidth] = useState(0);
  const adaptive = viewport != null;
  const labelWidth =
    adaptive && viewportWidth > 0
      ? Math.min(
          336,
          Math.max(160, Math.floor(viewportWidth * 0.28)),
          Math.floor(viewportWidth / 2),
        )
      : adaptive
        ? 160
        : LABEL_WIDTH;
  const dayWidth = adaptive
    ? Math.max(
        CALENDAR_SCALE[activeScale].minDayWidth,
        span > 0 ? (viewportWidth - labelWidth) / span : 0,
      )
    : SCALE_WIDTH[activeScale];
  const timelineWidth = adaptive
    ? span * dayWidth
    : Math.max(640, span * dayWidth);
  const gridRef = useRef<HTMLDivElement | null>(null);
  const previousWindow = useRef<string | null>(null);
  const previousScale = useRef<ScheduleScale | null>(null);
  const previousAnchor = useRef<string | undefined>(undefined);
  const centeredGrid = useRef<HTMLDivElement | null>(null);
  const previousGeometry = useRef({ viewportWidth, dayWidth, labelWidth });
  const scaleAnchor = useRef<number | null>(null);
  const desktopRowRefs = useRef<Array<HTMLDivElement | null>>([]);
  const today = scheduleDayIndex(householdLocalDate());
  const todayInRange = today != null && today >= startDay && today <= endDay;
  const windowKey = `${window.startDate}:${window.endDate}`;
  const anchorDate = viewport?.anchorDate;

  useLayoutEffect(() => {
    const grid = gridRef.current;
    if (!adaptive || !validWindow || mobile || !grid) return;
    const measure = () => setViewportWidth(grid.clientWidth);
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(grid);
    return () => observer.disconnect();
  }, [adaptive, mobile, validWindow]);

  useLayoutEffect(() => {
    const grid = gridRef.current;
    if (!grid || !validWindow) return;
    if (adaptive && viewportWidth !== grid.clientWidth) return;
    const changedWindow =
      centeredGrid.current !== grid || previousWindow.current !== windowKey;
    if (adaptive) {
      const previous = previousGeometry.current;
      const changedFocus =
        changedWindow ||
        previousAnchor.current !== anchorDate ||
        previousScale.current !== activeScale;
      const changedWidth = previous.viewportWidth !== viewportWidth;
      if (changedFocus || changedWidth) {
        const focusDay = changedFocus
          ? (scheduleDayIndex(anchorDate ?? "") ?? startDay)
          : startDay +
            (grid.scrollLeft +
              (previous.viewportWidth - previous.labelWidth) / 2) /
              previous.dayWidth -
            0.5;
        grid.scrollLeft = scheduleScrollLeft(
          focusDay,
          startDay,
          dayWidth,
          viewportWidth,
          timelineWidth,
          labelWidth,
        );
      }
      previousGeometry.current = { viewportWidth, dayWidth, labelWidth };
      previousAnchor.current = anchorDate;
      previousWindow.current = windowKey;
      previousScale.current = activeScale;
      centeredGrid.current = grid;
      return;
    }
    if (changedWindow || previousScale.current !== activeScale) {
      const focusDay = changedWindow
        ? todayInRange
          ? today
          : startDay
        : (scaleAnchor.current ?? startDay);
      grid.scrollLeft = scheduleScrollLeft(
        focusDay,
        startDay,
        dayWidth,
        grid.clientWidth,
        timelineWidth,
      );
      previousWindow.current = windowKey;
      previousScale.current = activeScale;
      scaleAnchor.current = null;
    }
    centeredGrid.current = grid;
  }, [
    activeScale,
    adaptive,
    anchorDate,
    dayWidth,
    labelWidth,
    mobile,
    startDay,
    timelineWidth,
    today,
    todayInRange,
    validWindow,
    viewportWidth,
    windowKey,
  ]);

  const chooseScale = (choice: ScheduleScale) => {
    if (viewport) {
      if (choice !== activeScale) viewport.onScaleChange(choice);
      return;
    }
    const grid = gridRef.current;
    if (grid && choice !== activeScale) {
      const dateArea = Math.max(0, grid.clientWidth - LABEL_WIDTH);
      scaleAnchor.current = Math.min(
        endDay,
        Math.max(
          startDay,
          startDay + (grid.scrollLeft + dateArea / 2) / dayWidth,
        ),
      );
    }
    setLocalScale(choice);
  };

  const scrollToToday = () => {
    const grid = gridRef.current;
    if (grid && todayInRange) {
      grid.scrollLeft = scheduleScrollLeft(
        today,
        startDay,
        dayWidth,
        grid.clientWidth,
        timelineWidth,
        labelWidth,
      );
    }
  };
  const months = useMemo(
    () => (validWindow && !mobile ? monthTicks(startDay, endDay) : []),
    [endDay, mobile, startDay, validWindow],
  );
  const minors = useMemo(
    () =>
      validWindow && !mobile && !(adaptive && activeScale === "month")
        ? minorTicks(startDay, endDay, activeScale)
        : [],
    [activeScale, adaptive, endDay, mobile, startDay, validWindow],
  );
  const rowLabel = useCallback(
    (row: ScheduleRow) => renderLabel?.(row) ?? row.name,
    [renderLabel],
  );
  const describe = useMemo(
    () => segmentDescriber(startDay, endDay),
    [endDay, startDay],
  );

  if (!validWindow) {
    return <p role="alert">The schedule date range is invalid.</p>;
  }

  // The CSS breakpoint hides the desktop SSR fallback on phones before hydration.
  const mobileList = mobile && (
    <div className="px-3 py-1 md:hidden">
      <RecordList aria-label={ariaLabel}>
        {rows.map((row) => {
          const indent = {
            paddingInlineStart: `${Math.min(row.depth, 6) * 12}px`,
          };
          return (
            <RecordRow
              key={row.id}
              clip={false}
              primary={
                <span
                  className="flex min-w-0 flex-1 items-center gap-2 font-medium"
                  style={indent}
                >
                  {row.expandable && onToggle && (
                    <button
                      type="button"
                      aria-label={`${row.expanded ? "Collapse" : "Expand"} ${row.name}`}
                      aria-expanded={row.expanded ?? false}
                      onClick={() => onToggle(row.id)}
                      className="-m-2 inline-flex size-11 shrink-0 items-center justify-center"
                    >
                      {row.expanded ? (
                        <ChevronDownIcon className="size-4" />
                      ) : (
                        <ChevronRightIcon className="size-4" />
                      )}
                    </button>
                  )}
                  <span className="min-w-0 flex-1 [&_a]:relative [&_a]:inline-flex [&_a]:max-w-full [&_a]:items-center [&_a]:[@media(pointer:coarse)]:after:absolute [&_a]:[@media(pointer:coarse)]:after:top-1/2 [&_a]:[@media(pointer:coarse)]:after:left-1/2 [&_a]:[@media(pointer:coarse)]:after:h-[max(100%,2.75rem)] [&_a]:[@media(pointer:coarse)]:after:w-[max(100%,2.75rem)] [&_a]:[@media(pointer:coarse)]:after:-translate-x-1/2 [&_a]:[@media(pointer:coarse)]:after:-translate-y-1/2">
                    {rowLabel(row)}
                  </span>
                </span>
              }
              secondary={
                row.meta ? (
                  <span className="block break-words" style={indent}>
                    {row.meta}
                  </span>
                ) : null
              }
              detail={
                row.group ? null : (
                  <span
                    className="block text-xs/5 text-muted-foreground"
                    style={indent}
                  >
                    {row.segments.length > 0
                      ? row.segments.map(describe).join(" · ")
                      : (row.noDateLabel ?? "No date")}
                  </span>
                )
              }
            />
          );
        })}
      </RecordList>
    </div>
  );
  const desktopGrid = !mobile && (
    <div
      ref={gridRef}
      className="hidden max-h-[min(70vh,48rem)] overflow-auto md:block"
      role="grid"
      aria-label={ariaLabel}
    >
      <div style={{ width: labelWidth + timelineWidth }}>
        <div
          className="sticky top-0 z-30 flex border-b border-border bg-card"
          style={{
            height:
              adaptive && activeScale === "month"
                ? HEADER_HEIGHT / 2
                : HEADER_HEIGHT,
          }}
          role="row"
        >
          <div
            className="sticky left-0 z-40 flex shrink-0 items-end border-r border-border bg-card px-2 pb-1 text-xs font-medium text-muted-foreground"
            style={{ width: labelWidth }}
            role="columnheader"
          >
            Activity
          </div>
          <div
            className="relative shrink-0 bg-card"
            style={{ width: timelineWidth }}
            role="columnheader"
            aria-label={`${formatDay(startDay)} to ${formatDay(endDay)}`}
          >
            <div className="absolute inset-x-0 top-0 h-7 border-b border-border">
              {months.map((tick, index) => (
                <span
                  key={tick.day}
                  className={cn(
                    "absolute top-1 truncate pl-1 text-xs font-medium",
                    adaptive && "border-l border-border",
                  )}
                  style={{
                    left: Math.max(0, (tick.day - startDay) * dayWidth),
                    width: adaptive
                      ? ((months[index + 1]?.day ?? endDay + 1) -
                          Math.max(startDay, tick.day)) *
                        dayWidth
                      : undefined,
                  }}
                >
                  {tick.label} {tick.year}
                </span>
              ))}
            </div>
            <div className="absolute inset-x-0 bottom-0 h-7">
              {minors.map((tick, index) => {
                const width =
                  ((minors[index + 1]?.day ?? endDay + 1) - tick.day) *
                  dayWidth;
                // A final partial week can be just one day wide. Keep the tick
                // and expose the full date without drawing a partial number.
                const markerOnly =
                  adaptive && activeScale === "week" && width < 48;
                return (
                  <span
                    key={tick.day}
                    className={cn(
                      "absolute top-1 overflow-hidden border-l border-border text-2xs whitespace-nowrap text-muted-foreground",
                      markerOnly ? "h-4" : "pl-1",
                    )}
                    style={{
                      left: (tick.day - startDay) * dayWidth,
                      width: adaptive ? width : undefined,
                    }}
                    title={markerOnly ? tick.label : undefined}
                  >
                    {markerOnly ? (
                      <span className="sr-only">{tick.label}</span>
                    ) : (
                      tick.label
                    )}
                  </span>
                );
              })}
            </div>
          </div>
        </div>

        <div className="relative">
          <div
            className="pointer-events-none absolute top-0 bottom-0"
            style={{ left: labelWidth, width: timelineWidth }}
            aria-hidden="true"
          >
            {months.map((tick) => (
              <span
                key={tick.day}
                className="absolute top-0 bottom-0 border-l border-border"
                style={{
                  left: (Math.max(startDay, tick.day) - startDay) * dayWidth,
                }}
              />
            ))}
            {todayInRange ? (
              <span
                data-testid="schedule-today-line"
                className="absolute top-0 bottom-0 z-10 border-l-2 border-signal/80"
                style={{
                  left: (today - startDay + (adaptive ? 0.5 : 0)) * dayWidth,
                }}
              />
            ) : null}
          </div>
          {layout === "packed" ? (
            <SchedulePackedLanes
              rows={rows}
              startDay={startDay}
              endDay={endDay}
              dayWidth={dayWidth}
              labelWidth={labelWidth}
              timelineWidth={timelineWidth}
              dateAreaWidth={adaptive ? viewportWidth - labelWidth : undefined}
              dayIndex={scheduleDayIndex}
              describe={describe}
              rowLabel={rowLabel}
              onRowActivate={onRowActivate}
            />
          ) : null}
          {(layout === "packed" ? [] : rows).map((row, index) => (
            <div
              key={row.id}
              ref={(node) => {
                desktopRowRefs.current[index] = node;
              }}
              role="row"
              tabIndex={0}
              aria-label={`${row.name}${row.meta ? `, ${row.meta}` : ""}${!row.group && row.segments.length === 0 ? `, ${row.noDateLabel ?? "No date"}` : ""}`}
              onKeyDown={(event) =>
                onRowKeyDown(
                  event,
                  index,
                  rows,
                  desktopRowRefs,
                  onToggle,
                  onRowActivate,
                )
              }
              className={cn(
                "relative flex border-b border-border/70 text-sm/5 focus-visible:z-20 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none",
                row.group ? "bg-muted/50 font-semibold" : "hover:bg-muted/40",
              )}
              style={{ height: ROW_HEIGHT }}
            >
              <div
                className={cn(
                  "sticky left-0 z-20 flex shrink-0 items-center gap-1 border-r border-border px-2",
                  row.group ? "bg-muted" : "bg-card",
                )}
                style={{ width: labelWidth }}
                role="rowheader"
              >
                <span
                  className="shrink-0"
                  style={{ width: Math.min(row.depth, 8) * 12 }}
                  aria-hidden="true"
                />
                {row.expandable && onToggle ? (
                  <button
                    type="button"
                    aria-label={`${row.expanded ? "Collapse" : "Expand"} ${row.name}`}
                    aria-expanded={row.expanded ?? false}
                    onClick={() => onToggle(row.id)}
                    className="inline-flex size-7 shrink-0 items-center justify-center rounded-sm hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                  >
                    {row.expanded ? (
                      <ChevronDownIcon className="size-3.5" />
                    ) : (
                      <ChevronRightIcon className="size-3.5" />
                    )}
                  </button>
                ) : !adaptive ? (
                  <span className="w-7 shrink-0" aria-hidden="true" />
                ) : null}
                <span className="min-w-0 flex-1 truncate [&_a]:max-w-full">
                  {rowLabel(row)}
                </span>
                {row.meta && (
                  <span
                    className={cn(
                      "max-w-24 shrink-0 truncate text-xs text-muted-foreground",
                      adaptive && "max-w-[35%]",
                    )}
                    title={row.meta}
                    aria-label={row.meta}
                  >
                    {row.metaShort ?? row.meta}
                  </span>
                )}
              </div>
              <div
                className="relative z-0 shrink-0 overflow-hidden"
                style={{ width: timelineWidth }}
                role="gridcell"
              >
                {!row.group && row.segments.length === 0 && (
                  <span className="absolute top-1.5 left-2 text-xs text-muted-foreground">
                    {row.noDateLabel ?? "No date"}
                  </span>
                )}
                {row.segments.map((segment) => {
                  const first = scheduleDayIndex(segment.startDate);
                  const last = scheduleDayIndex(
                    segment.endDate ?? segment.startDate,
                  );
                  if (
                    first == null ||
                    last == null ||
                    last < startDay ||
                    first > endDay ||
                    last < first
                  )
                    return null;
                  const left =
                    (Math.max(first, startDay) - startDay) * dayWidth;
                  const width = Math.max(
                    dayWidth,
                    (Math.min(last, endDay) - Math.max(first, startDay) + 1) *
                      dayWidth,
                  );
                  const color =
                    segment.color ??
                    (segment.variant === "reference"
                      ? "var(--chart-5)"
                      : "var(--chart-1)");
                  const style: CSSProperties = {
                    left,
                    backgroundColor: color,
                    borderColor: color,
                  };
                  const description = describe(segment);
                  return segment.variant === "milestone" ? (
                    <span
                      key={segment.id}
                      role="img"
                      aria-label={description}
                      title={description}
                      className={cn(
                        "absolute z-[1] size-2 rotate-45 border bg-card",
                        adaptive ? "top-1 -translate-x-1/2" : "top-3",
                      )}
                      style={{
                        ...style,
                        left:
                          left +
                          (adaptive
                            ? dayWidth / 2
                            : Math.max(0, dayWidth / 2 - 4)),
                        ...(adaptive
                          ? {
                              width: Math.min(8, dayWidth / Math.SQRT2),
                              height: Math.min(8, dayWidth / Math.SQRT2),
                            }
                          : {}),
                      }}
                    />
                  ) : (
                    <span
                      key={segment.id}
                      role="img"
                      aria-label={description}
                      title={description}
                      className={cn(
                        "absolute top-[8px] flex h-4 max-w-none items-center overflow-hidden rounded-[2px] border px-1 text-2xs leading-none font-medium whitespace-nowrap text-primary-foreground",
                        segment.variant === "reference" &&
                          "border-dashed bg-transparent! text-foreground",
                      )}
                      style={{ ...style, width }}
                    >
                      {width >= 96 ? (
                        <span className="block min-w-0 truncate">
                          {segment.label}
                        </span>
                      ) : null}
                    </span>
                  );
                })}
              </div>
            </div>
          ))}
        </div>
      </div>
    </div>
  );

  return (
    <div className="min-w-0 border border-border bg-card">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-2 py-1 md:min-h-8">
        <span className="truncate text-xs font-medium text-muted-foreground">
          {ariaLabel}
        </span>
        <div
          className="hidden items-center gap-0.5 md:flex"
          aria-label={adaptive ? "Schedule zoom" : "Schedule scale"}
        >
          {todayInRange && (
            <button
              type="button"
              onClick={scrollToToday}
              className="mr-2 min-h-7 rounded-sm px-2 text-xs font-medium text-primary hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
            >
              {adaptive ? "Center today" : "Today"}
            </button>
          )}
          {(["day", "week", "month"] as const).map((choice) => (
            <button
              key={choice}
              type="button"
              aria-pressed={activeScale === choice}
              onClick={() => chooseScale(choice)}
              className={cn(
                "min-h-7 rounded-sm px-2 text-xs focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none",
                !adaptive && "capitalize",
                activeScale === choice
                  ? "bg-muted text-foreground"
                  : "text-muted-foreground hover:bg-muted",
              )}
            >
              {adaptive ? CALENDAR_SCALE[choice].label : choice}
            </button>
          ))}
        </div>
      </div>

      {mobileList}
      {desktopGrid}
      {rows.length === 0 && (
        <Description className="px-3 py-4">
          {adaptive
            ? "No matching tasks or plantings in this schedule."
            : "No schedule rows in this view."}
        </Description>
      )}
    </div>
  );
}
