"use client";
/* oxlint-disable jsx-a11y/prefer-tag-over-role -- The month grid is a CSS grid with a continuous bar overlay per week row; table elements cannot host that layout, so ARIA grid roles carry the semantics. */

import { mergeProps } from "@base-ui/react/merge-props";
import { useRender } from "@base-ui/react/use-render";
import { fitRows } from "@cubby/shared/calendar-layout/layout";
import { cn } from "cn";
// oxlint-disable-next-line cubby/no-inline-display-format -- caller-supplied calendar patterns
import { addDays, format } from "date-fns";
import {
  type CSSProperties,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";

import { useCalendarDayCell } from "~/features/calendar/calendar-day-interaction";
import {
  useEventCalendar,
  useEventCalendarDay,
  useEventCalendarMonthSlots,
  useEventCalendarSelector,
  useEventCalendarSettings,
  useEventCalendarWeek,
} from "~/features/calendar/event-calendar/event-calendar-context";
import {
  useEventCalendarDrop,
  wasRecentChipPress,
  wasRecentDrag,
} from "~/features/calendar/event-calendar/event-calendar-dnd";
import {
  EVENT_CALENDAR_GHOST,
  EventCalendarDropPlaceholder,
  EventCalendarEvent,
} from "~/features/calendar/event-calendar/event-calendar-event";
import {
  captureEventCalendarChipFocus,
  releaseEventCalendarChipFocus,
  restoreEventCalendarChipFocus,
} from "~/features/calendar/event-calendar/event-calendar-focus";
import {
  getDayKey,
  getRangeKey,
  toZoned,
  WEEK_ROW,
  weekRowMinHeights,
  zonedStartOfDay,
} from "~/features/calendar/event-calendar/event-calendar-lib";
import type {
  CalendarPeriod,
  EventCalendarDateRange,
  EventCalendarDensity,
  EventCalendarDragState,
} from "~/features/calendar/event-calendar/event-calendar-types";
import { formatPlainDate } from "~/lib/plain-date";
import { Skeleton } from "~/ui/primitives/skeleton";

// Layout-effect on the client (restore focus before paint), plain effect on
// the server (never runs there) to avoid the SSR useLayoutEffect warning.
const useIsoLayoutEffect =
  typeof window !== "undefined" ? useLayoutEffect : useEffect;

const DAY_MS = 86_400_000;
// A single-day occurrence can still be 25h long across a fall-back day.
const SINGLE_DAY_MS = 25 * 3_600_000;

interface EventCalendarMonthViewProps extends useRender.ComponentProps<"div"> {}

/** Month and 4 weeks fold each day to "+N more" so the period fits one screen. */
const FOLDS: ReadonlySet<CalendarPeriod> = new Set(["4-weeks", "month"]);
/** A folded row never drops below this many lines, even past the screen. */
const MIN_FOLD_LINES = 4;
/** Room kept under a folded grid. */
const FOLD_BOTTOM_GAP = 4;

/**
 * Week and 2 weeks draw each record as its full card (up to three lines, a
 * dashed outline while tentative); Week's trailing next week and the folded
 * periods give it one line.
 */
function rowDensity(period: CalendarPeriod, row: number): EventCalendarDensity {
  return period === "fortnight" || (period === "week" && row === 0)
    ? "card"
    : "line";
}

/**
 * The height the grid body can take without the page scrolling: from its top
 * to the bottom of the viewport, less whatever the page draws below it.
 */
function useFoldHeight(enabled: boolean) {
  const ref = useRef<HTMLDivElement | null>(null);
  const [height, setHeight] = useState<number | null>(null);
  useIsoLayoutEffect(() => {
    if (!enabled) return;
    const measure = () => {
      const body = ref.current;
      if (!body) return;
      const rect = body.getBoundingClientRect();
      const below = Math.max(
        0,
        document.documentElement.scrollHeight - (rect.bottom + window.scrollY),
      );
      setHeight(
        Math.floor(
          window.innerHeight -
            (rect.top + window.scrollY) -
            below -
            FOLD_BOTTOM_GAP,
        ),
      );
    };
    measure();
    window.addEventListener("resize", measure);
    return () => window.removeEventListener("resize", measure);
  }, [enabled]);
  return { ref, height: enabled ? height : null };
}

/**
 * The day grid for a week (with the next week compact below), a fortnight,
 * four weeks or a month. Spans stack first, in up to three lanes per week;
 * records follow in each day. Week and 2 weeks grow to fit every record; 4
 * weeks and Month share the screen's height between their rows and fold what
 * does not fit into a "+N more" that opens the day.
 */
function EventCalendarMonthView({
  className,
  render,
  ...props
}: EventCalendarMonthViewProps) {
  const settings = useEventCalendarSettings();
  const visibleRange = useEventCalendarSelector<
    unknown,
    EventCalendarDateRange
  >((state) => state.visibleRange, {
    isEqual: (a, b) => getRangeKey(a) === getRangeKey(b),
  });
  const anchorDate = useEventCalendarSelector((state) => state.date);
  const activeRange = useEventCalendarSelector((state) => state.activeRange);
  const period = useEventCalendarSelector((state) => state.period);

  const weeks = useMemo(() => {
    const days: Date[] = [];
    let cursor = zonedStartOfDay(visibleRange.start, settings.timeZone);
    while (cursor < visibleRange.end) {
      days.push(cursor);
      cursor = zonedStartOfDay(
        addDays(toZoned(cursor, settings.timeZone), 1),
        settings.timeZone,
      );
    }
    const rows: Date[][] = [];
    for (let i = 0; i < days.length; i += 7) rows.push(days.slice(i, i + 7));
    return rows;
  }, [visibleRange, settings.timeZone]);

  const headerDays = weeks[0] ?? [];
  const title = settings.i18n.functions.formatTitle(period, {
    date: toZoned(anchorDate, settings.timeZone),
    activeRange,
    visibleRange,
    locale: settings.locale,
  });

  const instance = useEventCalendar();
  const slots = useEventCalendarMonthSlots();
  const railed = Boolean(slots.renderWeekRail);
  const gridTemplateColumns = `repeat(${headerDays.length}, minmax(0, 1fr))${
    railed ? " var(--ec-week-rail-w, 8.5rem)" : ""
  }`;
  // Each row's busiest day, its span lanes and its hidden spans, as one
  // string so the selector stays referentially stable between unrelated
  // store updates. A day's note (such as "+2 more late") takes a line.
  const rowDemands = useEventCalendarSelector(
    () => {
      const index = instance.internals.getIndex();
      return weeks
        .map((week, rowIndex) => {
          const busiest = Math.max(
            0,
            ...week.map(
              (day) =>
                (index.byDay.get(getDayKey(day, settings.timeZone))?.singles
                  .length ?? 0) + (slots.renderDayNote?.(day) == null ? 0 : 1),
            ),
          );
          const row = index.weekRows.find((item) => item.rowIndex === rowIndex);
          return `${busiest}:${row?.lanes ?? 0}:${row?.hiddenSpans ?? 0}`;
        })
        .join(",");
    },
    { calendar: instance },
  );
  const demands = rowDemands.split(",").map((demand) => {
    const [busiest = 0, lanes = 0, hiddenSpans = 0] = demand
      .split(":")
      .map(Number);
    return { busiest, lanes, hiddenSpans };
  });
  const folds = FOLDS.has(period);
  const fold = useFoldHeight(folds);
  const rowFixed = WEEK_ROW.header + WEEK_ROW.pad + 1;
  const fitted =
    fold.height === null
      ? null
      : fitRows(
          demands.map(({ busiest, lanes }) => ({
            lanes: lanes + busiest,
            fixed: rowFixed,
          })),
          {
            height: fold.height,
            lanePitch: WEEK_ROW.line,
            minLanes: MIN_FOLD_LINES,
          },
        );
  const gridTemplateRows = fitted
    ? fitted.heights.map((height) => `${Math.floor(height)}px`).join(" ")
    : weekRowMinHeights(
        demands.map((demand, row) => ({
          ...demand,
          recordPx:
            rowDensity(period, row) === "card" ? WEEK_ROW.card : WEEK_ROW.line,
        })),
      )
        .map((height) => `minmax(${height}px, auto)`)
        .join(" ");

  const defaultProps = {
    "data-slot": "event-calendar-month-view",
    "data-view": period,
    role: "grid",
    "aria-label": title,
    className: cn("flex flex-col", className),
    children: (
      <>
        <div
          role="row"
          data-slot="event-calendar-month-header"
          // @container scopes the narrow-label breakpoint to the header row
          className="@container grid border-b border-border bg-well"
          style={{ gridTemplateColumns }}
        >
          {headerDays.map((day) => (
            <div
              key={day.getTime()}
              role="columnheader"
              className="truncate px-1.5 py-0.5 text-2xs font-medium text-muted-foreground"
            >
              <span className="@max-[36rem]:hidden">
                {format(
                  toZoned(day, settings.timeZone),
                  settings.i18n.formats.monthDayHeader,
                  { locale: settings.locale },
                )}
              </span>
              <span className="hidden @max-[36rem]:inline">
                {format(
                  toZoned(day, settings.timeZone),
                  settings.i18n.formats.monthDayHeaderNarrow,
                  { locale: settings.locale },
                )}
              </span>
            </div>
          ))}
          {railed && (
            <div
              role="columnheader"
              className="truncate border-s px-1.5 py-0.5 text-2xs font-medium text-muted-foreground"
            >
              {slots.weekRailLabel ?? "Week"}
            </div>
          )}
        </div>
        <div
          ref={fold.ref}
          data-slot="event-calendar-month-body"
          data-folded={fitted ? "" : undefined}
          className="grid"
          style={{ gridTemplateRows }}
        >
          {weeks.map((week, rowIndex) => {
            const demand = demands[rowIndex];
            const height = fitted?.heights[rowIndex];
            return (
              <EventCalendarMonthWeek
                key={week[0]!.getTime()}
                week={week}
                rowIndex={rowIndex}
                gridTemplateColumns={gridTemplateColumns}
                // Two fortnight rows are two WEEKS - the boundary the reader
                // plans against - and earn the ledger's band rule.
                divider={period === "fortnight" ? "rule" : "hairline"}
                density={rowDensity(period, rowIndex)}
                lanes={demand?.lanes ?? 0}
                hiddenSpans={demand?.hiddenSpans ?? 0}
                lines={
                  height === undefined
                    ? null
                    : Math.max(
                        1,
                        Math.floor((height - rowFixed) / WEEK_ROW.line) -
                          (demand?.lanes ?? 0),
                      )
                }
                isFirstRow={rowIndex === 0}
              />
            );
          })}
        </div>
      </>
    ),
  };

  return useRender({
    defaultTagName: "div",
    render,
    props: mergeProps<"div">(defaultProps, props),
  });
}

function EventCalendarMonthWeek({
  week,
  rowIndex,
  gridTemplateColumns,
  divider,
  density,
  lanes,
  hiddenSpans,
  lines,
  isFirstRow,
}: {
  week: Date[];
  rowIndex: number;
  gridTemplateColumns: string;
  divider: "hairline" | "rule";
  density: EventCalendarDensity;
  /** Span lanes the row draws over every cell before its own records. */
  lanes: number;
  /** Spans past the lane cap, for the week gutter. */
  hiddenSpans: number;
  /** Record lines each cell has room for, or null when the row grows to fit. */
  lines: number | null;
  isFirstRow: boolean;
}) {
  const settings = useEventCalendarSettings();
  const slots = useEventCalendarMonthSlots();
  const firstDay = week[0]!;
  const { bars, rowStart } = useEventCalendarWeek(firstDay);
  const rowStartMs = zonedStartOfDay(
    rowStart ?? firstDay,
    settings.timeZone,
  ).getTime();
  // Day offsets from the TRUE row start (0-6) for each visible column.
  const offsets = week.map((d) =>
    Math.round(
      (zonedStartOfDay(d, settings.timeZone).getTime() - rowStartMs) / DAY_MS,
    ),
  );
  const gridPos = (colStart: number, colSpan: number) => {
    let start = -1;
    let end = -1;
    for (let o = colStart; o < colStart + colSpan; o++) {
      const col = offsets.indexOf(o);
      if (col === -1) continue;
      if (start === -1) start = col;
      end = col;
    }
    return start === -1 ? null : { col: start, span: end - start + 1 };
  };

  // The proposed span of a dragged bar, drawn in its lane as a dashed slot.
  // A single-day move is shown inline in its target cell instead.
  const dragGhost = useEventCalendarSelector<
    unknown,
    | (Pick<EventCalendarDragState, "kind" | "valid" | "occurrence"> & {
        colStart: number;
        colSpan: number;
        color?: string;
      })
    | null
  >(
    (state) => {
      const drag = state.drag;
      if (!drag) return null;
      if (
        drag.proposedEnd.getTime() - drag.proposedStart.getTime() <=
        SINGLE_DAY_MS
      )
        return null;
      const rowEndMs = rowStartMs + 7 * DAY_MS;
      const startDayMs = zonedStartOfDay(
        drag.proposedStart,
        settings.timeZone,
      ).getTime();
      // exclusive end -> the last covered day
      const lastDayMs = zonedStartOfDay(
        new Date(drag.proposedEnd.getTime() - 1),
        settings.timeZone,
      ).getTime();
      if (startDayMs >= rowEndMs || lastDayMs < rowStartMs) return null;
      const startCol = Math.max(
        0,
        Math.round((startDayMs - rowStartMs) / DAY_MS),
      );
      const endCol = Math.min(6, Math.round((lastDayMs - rowStartMs) / DAY_MS));
      if (endCol < startCol) return null;
      return {
        kind: drag.kind,
        valid: drag.valid,
        occurrence: drag.occurrence,
        colStart: startCol,
        colSpan: endCol - startCol + 1,
        color: drag.occurrence.event.color,
      };
    },
    {
      isEqual: (a, b) =>
        a === b ||
        (a !== null &&
          b !== null &&
          a.colStart === b.colStart &&
          a.colSpan === b.colSpan &&
          a.valid === b.valid &&
          a.occurrence.key === b.occurrence.key),
    },
  );
  const ghostPos = dragGhost
    ? gridPos(dragGhost.colStart, dragGhost.colSpan)
    : null;
  const ghostLane = dragGhost
    ? (bars.find((b) => b.occurrence.key === dragGhost.occurrence.key)?.lane ??
      0)
    : 0;

  return (
    <div
      role="row"
      data-slot="event-calendar-month-row"
      className={cn(
        "relative grid min-h-0 border-b border-border last:border-b-0",
        divider === "rule" && "border-b-foreground",
      )}
      style={{ gridTemplateColumns }}
    >
      {week.map((day, col) => (
        <EventCalendarMonthCell
          key={day.getTime()}
          day={day}
          lanes={lanes}
          lines={lines}
          density={density}
          isFirst={isFirstRow && col === 0}
          isLast={col === week.length - 1}
        />
      ))}
      {slots.renderWeekRail && (
        <div
          role="gridcell"
          data-slot="event-calendar-month-week-rail"
          className="min-w-0 border-s px-1.5 py-1"
        >
          {slots.renderWeekRail(week, { rowIndex, hiddenSpans })}
        </div>
      )}
      {/* Continuous bar overlay: one element per bar, placed by grid-column so
          a cross-day span is a single unbroken block. pointer-events pass
          through the gaps to the cells below. NOT aria-hidden - these are the
          real interactive bars. */}
      {(bars.length > 0 || (dragGhost && ghostPos)) && (
        <div
          data-slot="event-calendar-month-bar-overlay"
          className="pointer-events-none absolute inset-x-0 z-10 grid"
          style={{
            top: WEEK_ROW.header,
            gridTemplateColumns,
            gridAutoRows: WEEK_ROW.line,
          }}
        >
          {bars.map((bar) => {
            const pos = gridPos(bar.colStart ?? 0, bar.colSpan ?? 1);
            if (!pos) return null;
            const spill = (bar.labelSpan ?? pos.span) / pos.span;
            return (
              <div
                key={bar.occurrence.key}
                className="pointer-events-auto z-10 flex min-w-0 items-center px-1"
                style={{
                  gridColumn: `${pos.col + 1} / span ${pos.span}`,
                  gridRow: (bar.lane ?? 0) + 1,
                }}
              >
                <EventCalendarEvent
                  segment={bar}
                  className={cn("h-[18px]", spill > 1 && "overflow-visible")}
                  // SAFETY: React CSSProperties omits custom properties; this is a unitless ratio.
                  style={{ "--ec-label-spill": spill } as CSSProperties}
                />
              </div>
            );
          })}
          {dragGhost && ghostPos && (
            <div
              aria-hidden
              className="z-10 min-w-0 px-1"
              style={{
                gridColumn: `${ghostPos.col + 1} / span ${ghostPos.span}`,
                gridRow: ghostLane + 1,
              }}
            >
              <div
                data-slot="event-calendar-drag-ghost"
                data-kind={dragGhost.kind}
                data-drop-invalid={!dragGhost.valid || undefined}
                className={cn(
                  "h-[18px] rounded-sm",
                  EVENT_CALENDAR_GHOST.move,
                  !dragGhost.valid && EVENT_CALENDAR_GHOST.invalid,
                )}
                // SAFETY: React CSSProperties omits custom properties; this is a CSS color.
                style={
                  {
                    "--ec-event-color":
                      dragGhost.color ?? "var(--color-primary)",
                  } as CSSProperties
                }
              />
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function EventCalendarMonthCell({
  day,
  lanes,
  lines,
  density,
  isFirst,
  isLast,
}: {
  day: Date;
  /** Bar lanes the row draws over every cell before its own events. */
  lanes: number;
  /** Record lines this cell has room for; null grows the row instead. */
  lines: number | null;
  density: EventCalendarDensity;
  /** Very first cell in the grid — prints the month label on week-aligned grids. */
  isFirst: boolean;
  /** Last column in the row - drops the right border so the grid's outer edge
   *  is owned by the container, not a doubled cell border. Passed explicitly
   *  because the bar overlay renders after the cells, so `:last-child` is
   *  unreliable on rows that have bars. */
  isLast: boolean;
}) {
  const settings = useEventCalendarSettings();
  const drop = useEventCalendarDrop(day, true);
  const slots = useEventCalendarMonthSlots();
  const note = slots.renderDayNote?.(day) ?? null;
  const slot = slots.renderDaySlot?.(day) ?? null;
  const { segments, isToday, isOutside } = useEventCalendarDay(day);
  const period = useEventCalendarSelector((state) => state.period);
  const loading = useEventCalendarSelector((state) => state.loading);
  // The calendar shell's selection, keys, peek and range drag, when mounted.
  const dayCell = useCalendarDayCell(formatPlainDate(day));

  const dayStart = zonedStartOfDay(day, settings.timeZone);
  const dayEnd = addDays(toZoned(dayStart, settings.timeZone), 1);
  const zonedDay = toZoned(day, settings.timeZone);

  const isDropTarget = useEventCalendarSelector<
    unknown,
    "valid" | "invalid" | null
  >((state) => {
    const drag = state.drag;
    if (!drag) return null;
    const covered = drag.proposedStart < dayEnd && drag.proposedEnd > dayStart;
    if (!covered) return null;
    return drag.valid ? "valid" : "invalid";
  });
  // A single-day move landing on THIS day from another day: the cell shows a
  // placeholder after its own events, where the card will land.
  const inlineDrop = useEventCalendarSelector<
    unknown,
    { valid: boolean; color?: string } | null
  >(
    (state) => {
      const drag = state.drag;
      if (!drag || drag.kind !== "move") return null;
      if (
        drag.proposedEnd.getTime() - drag.proposedStart.getTime() >
        SINGLE_DAY_MS
      )
        return null;
      const dropDayMs = zonedStartOfDay(
        drag.proposedStart,
        settings.timeZone,
      ).getTime();
      if (dropDayMs !== dayStart.getTime()) return null;
      if (
        zonedStartOfDay(drag.occurrence.start, settings.timeZone).getTime() ===
        dayStart.getTime()
      )
        return null;
      return { valid: drag.valid, color: drag.occurrence.event.color };
    },
    {
      isEqual: (a, b) =>
        a === b ||
        (a !== null &&
          b !== null &&
          a.valid === b.valid &&
          a.color === b.color),
    },
  );

  // No dep array: the replacement for a chip that lost focus to a commit can
  // appear on any re-render of any cell, and a cell with nothing to restore
  // bails after two comparisons.
  const rootRef = useRef<HTMLDivElement | null>(null);
  const setDropNode = drop.setNodeRef;
  const registerCell = useCallback(
    (node: HTMLDivElement | null) => {
      rootRef.current = node;
      setDropNode(node);
    },
    [setDropNode],
  );
  useIsoLayoutEffect(() => {
    restoreEventCalendarChipFocus(rootRef.current, segments.singles);
  });

  // What the cell has room for: every record when the row grows; else as
  // many as fit, with the last line given to "+N more" when some do not.
  const singles = segments.singles;
  const noteLines = note === null ? 0 : 1;
  const fits = lines === null || singles.length + noteLines <= lines;
  const shown = fits
    ? singles
    : singles.slice(0, Math.max(0, (lines ?? 0) - 1 - noteLines));
  const hidden = singles.length - shown.length;
  const showSlot =
    slot !== null &&
    (lines === null || singles.length + noteLines + 1 <= lines);
  // Only a month's leading and trailing days are outside its period; Week's
  // next week is a preview of the same plan, not padding.
  const outside = isOutside && period === "month";
  const dayLabel = format(zonedDay, settings.i18n.formats.monthCellAriaLabel, {
    locale: settings.locale,
  });

  return (
    // oxlint-disable-next-line jsx-a11y/click-events-have-key-events jsx-a11y/interactive-supports-focus -- Clicking empty cell space is a pointer shortcut; in the calendar shell the focusable cell's Enter is the keyboard path to the same action.
    <div
      {...dayCell}
      ref={registerCell}
      role="gridcell"
      data-slot="event-calendar-month-cell"
      data-dnd-distance="4"
      data-today={isToday || undefined}
      data-outside={outside || undefined}
      data-ec-day={dayStart.getTime()}
      data-drop-target={isDropTarget ?? undefined}
      aria-label={dayLabel}
      className={cn(
        "group/ec-cell relative flex min-h-0 min-w-0 flex-col overflow-hidden pb-1",
        !isLast && "border-e border-border",
        outside && "bg-well",
      )}
      onClick={(e) => {
        if (wasRecentDrag() || wasRecentChipPress()) return;
        if (dayCell) dayCell.onClick(e);
        else settings.onSlotClick?.({ date: day, allDay: true, period }, e);
      }}
    >
      <div
        className="flex shrink-0 items-center gap-1 px-1.5"
        style={{ height: WEEK_ROW.header }}
      >
        <span
          data-slot="event-calendar-month-day-number"
          className={cn(
            "flex h-5 min-w-5 shrink-0 items-center justify-center rounded-chip px-1 text-xs font-medium tabular-nums",
            outside && "text-muted-foreground",
            // the fill marks today; a lighter weight cancels the way white
            // digits on the fill read bolder than the digits around them
            isToday && "bg-primary font-normal text-primary-foreground",
          )}
        >
          {zonedDay.getDate() === 1 || isFirst
            ? format(zonedDay, "MMM d", { locale: settings.locale })
            : format(zonedDay, settings.i18n.formats.monthCellDay, {
                locale: settings.locale,
              })}
        </span>
      </div>
      <div
        data-slot="event-calendar-month-cell-content"
        className="flex min-w-0 flex-col px-1"
      >
        {lanes > 0 && (
          <div
            aria-hidden
            className="shrink-0"
            style={{ height: lanes * WEEK_ROW.line }}
          />
        )}
        {shown.map((segment) => (
          <EventCalendarEvent
            key={segment.occurrence.key}
            segment={segment}
            density={density}
            // Remember the chip holding focus so a commit that re-keys it can
            // hand focus back to the remounted one (see restoreChipFocus)
            onFocus={(e) => {
              captureEventCalendarChipFocus(
                e.currentTarget,
                segment.occurrence.eventId,
              );
            }}
            // A chip still in the tree lost focus on its own, so there is
            // nothing to restore; only a blur from the remount is kept.
            onBlur={(e) => {
              releaseEventCalendarChipFocus(e.currentTarget);
            }}
            className="shrink-0"
          />
        ))}
        {note}
        {hidden > 0 && (
          <button
            type="button"
            data-slot="event-calendar-month-more"
            aria-label={`${hidden} more on ${dayLabel}`}
            className="flex h-5 shrink-0 cursor-pointer items-center rounded-sm px-1 text-start text-2xs font-medium text-muted-foreground outline-none hover:bg-well hover:text-foreground focus-visible:ring-2 focus-visible:ring-primary"
            onClick={(e) => {
              e.stopPropagation();
              settings.onSlotClick?.({ date: day, allDay: true, period }, e);
            }}
          >
            +{hidden} more
          </button>
        )}
        {loading && <Skeleton className="h-9 shrink-0 rounded-sm" />}
        {inlineDrop && (
          <EventCalendarDropPlaceholder
            color={inlineDrop.color}
            valid={inlineDrop.valid}
            className={cn("rounded-sm", density === "card" ? "h-9" : "h-5")}
          />
        )}
        {showSlot && !loading && slot}
      </div>
    </div>
  );
}

export { EventCalendarMonthView };
