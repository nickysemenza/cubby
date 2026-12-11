"use client";
/* oxlint-disable jsx-a11y/prefer-tag-over-role -- The month grid is a CSS grid with a continuous bar overlay per week row; table elements cannot host that layout, so ARIA grid roles carry the semantics. */

import { mergeProps } from "@base-ui/react/merge-props";
import { useRender } from "@base-ui/react/use-render";
import { PlusIcon } from "@phosphor-icons/react/dist/csr/Plus";
import { cn } from "cn";
import { addDays, format } from "date-fns";
import {
  type CSSProperties,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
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
  EventCalendarDateRange,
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

/**
 * The day grid for a week, a fortnight or a month. Rows size to their
 * content: every event shows in full, so the grid scrolls instead of folding.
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
  // Each row's busiest day and bar lanes, as one string so the selector stays
  // referentially stable between unrelated store updates.
  const rowDemands = useEventCalendarSelector(
    () => {
      const index = instance.internals.getIndex();
      return weeks
        .map((week, rowIndex) => {
          const busiest = Math.max(
            0,
            ...week.map(
              (day) =>
                index.byDay.get(getDayKey(day, settings.timeZone))?.singles
                  .length ?? 0,
            ),
          );
          const bars =
            index.weekRows.find((row) => row.rowIndex === rowIndex)?.bars ?? [];
          const lanes = bars.reduce(
            (max, bar) => Math.max(max, (bar.lane ?? 0) + 1),
            0,
          );
          return `${busiest}:${lanes}`;
        })
        .join(",");
    },
    { calendar: instance },
  );
  const demands = rowDemands.split(",").map((demand) => {
    const [busiest = 0, lanes = 0] = demand.split(":").map(Number);
    return { busiest, lanes };
  });
  const rowHeights = weekRowMinHeights(demands);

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
          data-slot="event-calendar-month-body"
          className="grid"
          style={{
            gridTemplateRows: rowHeights
              .map((height) => `minmax(${height}px, auto)`)
              .join(" "),
          }}
        >
          {weeks.map((week, rowIndex) => (
            <EventCalendarMonthWeek
              key={week[0]!.getTime()}
              week={week}
              gridTemplateColumns={gridTemplateColumns}
              // Two fortnight rows are two WEEKS - the boundary the reader
              // plans against - and earn the ledger's band rule.
              divider={period === "fortnight" ? "rule" : "hairline"}
              lanes={demands[rowIndex]?.lanes ?? 0}
              isFirstRow={rowIndex === 0}
            />
          ))}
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
  gridTemplateColumns,
  divider,
  lanes,
  isFirstRow,
}: {
  week: Date[];
  gridTemplateColumns: string;
  divider: "hairline" | "rule";
  lanes: number;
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
          {slots.renderWeekRail(week)}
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
            gridAutoRows: WEEK_ROW.lane,
          }}
        >
          {bars.map((bar) => {
            const pos = gridPos(bar.colStart ?? 0, bar.colSpan ?? 1);
            if (!pos) return null;
            return (
              <div
                key={bar.occurrence.key}
                className="pointer-events-auto z-10 min-w-0 px-1"
                style={{
                  gridColumn: `${pos.col + 1} / span ${pos.span}`,
                  gridRow: (bar.lane ?? 0) + 1,
                }}
              >
                <EventCalendarEvent segment={bar} className="h-[18px]" />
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
  isFirst,
  isLast,
}: {
  day: Date;
  /** Bar lanes the row draws over every cell before its own events. */
  lanes: number;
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
  const dayMeta = useEventCalendarMonthSlots().renderDayMeta?.(day) ?? null;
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

  return (
    // oxlint-disable-next-line jsx-a11y/click-events-have-key-events jsx-a11y/interactive-supports-focus -- Clicking empty cell space is a pointer shortcut; the cell's labelled Add button (or, in the calendar shell, the focusable cell's Enter) is the keyboard path to the same action.
    <div
      {...dayCell}
      ref={registerCell}
      role="gridcell"
      data-slot="event-calendar-month-cell"
      data-dnd-distance="4"
      data-today={isToday || undefined}
      data-outside={isOutside || undefined}
      data-ec-day={dayStart.getTime()}
      data-drop-target={isDropTarget ?? undefined}
      aria-label={format(zonedDay, settings.i18n.formats.monthCellAriaLabel, {
        locale: settings.locale,
      })}
      className={cn(
        "group/ec-cell relative flex min-h-0 min-w-0 flex-col pb-1",
        !isLast && "border-e border-border",
        isOutside &&
          "bg-well/70 [&_[data-slot=event-calendar-event]]:opacity-55",
      )}
      onClick={(e) => {
        if (wasRecentDrag() || wasRecentChipPress()) return;
        if (dayCell) dayCell.onClick(e);
        else settings.onSlotClick?.({ date: day, allDay: true, period }, e);
      }}
    >
      <div
        className="flex shrink-0 items-center gap-1 px-1"
        style={{ height: WEEK_ROW.header }}
      >
        <span
          data-slot="event-calendar-month-day-number"
          className={cn(
            "flex h-5 min-w-5 shrink-0 items-center justify-center rounded-full px-1 text-2xs font-medium tabular-nums",
            isOutside && "text-muted-foreground",
            // the filled circle marks today; a lighter weight cancels the way
            // white digits on the fill read bolder than the digits around them
            isToday && "bg-primary font-normal text-primary-foreground",
          )}
        >
          {zonedDay.getDate() === 1 || (isFirst && period !== "month")
            ? format(zonedDay, "MMM d", { locale: settings.locale })
            : format(zonedDay, settings.i18n.formats.monthCellDay, {
                locale: settings.locale,
              })}
        </span>
        <button
          type="button"
          data-slot="event-calendar-day-add"
          aria-label={settings.i18n.labels.addEvent}
          className="flex size-4 shrink-0 cursor-pointer items-center justify-center rounded-sm text-muted-foreground opacity-0 transition-opacity group-hover/ec-cell:opacity-100 hover:bg-well hover:text-foreground focus-visible:opacity-100"
          onClick={(e) => {
            e.stopPropagation();
            settings.onSlotClick?.({ date: day, allDay: true, period }, e);
          }}
        >
          <PlusIcon className="size-3" aria-hidden="true" />
        </button>
        {dayMeta != null && (
          <span
            data-slot="event-calendar-month-day-meta"
            className="ms-auto min-w-0 truncate"
          >
            {dayMeta}
          </span>
        )}
      </div>
      <div
        data-slot="event-calendar-month-cell-content"
        className="flex min-w-0 flex-col px-1"
      >
        {lanes > 0 && (
          <div
            aria-hidden
            className="shrink-0"
            style={{ height: lanes * WEEK_ROW.lane }}
          />
        )}
        {segments.singles.map((segment) => (
          <EventCalendarEvent
            key={segment.occurrence.key}
            segment={segment}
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
        {loading && <Skeleton className="h-9 shrink-0 rounded-sm" />}
        {inlineDrop && (
          <EventCalendarDropPlaceholder
            color={inlineDrop.color}
            valid={inlineDrop.valid}
            className="h-6 rounded-sm"
          />
        )}
      </div>
    </div>
  );
}

export { EventCalendarMonthView };
