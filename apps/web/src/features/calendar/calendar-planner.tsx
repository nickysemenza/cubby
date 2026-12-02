import {
  calendarItemKey,
  type CalendarDaySummary,
  type CalendarItem,
} from "@cubby/schemas/calendar";
import { fieldValueOf } from "@cubby/schemas/field-envelope";
import { cn } from "cn";
import { addDays, addMonths, getDaysInMonth } from "date-fns";
import { useCallback, useId, useMemo, useRef, useState } from "react";

import { formatCalendarDay } from "~/lib/date-format";
import { formatCompactCurrency, formatCurrency } from "~/lib/number-format";
import { formatPlainDate, parsePlainDate } from "~/lib/plain-date";
import {
  createPopoverHandle,
  Popover,
  PopoverContent,
  PopoverHeader,
  PopoverTitle,
  PopoverTrigger,
} from "~/ui/primitives/popover";
import { Skeleton } from "~/ui/primitives/skeleton";

import { CalendarDayList, isOngoingItem } from "./calendar-day-list";
import {
  calendarDayLineClassName,
  CalendarItemPresentation,
} from "./calendar-item-row";
import { calendarItemPresentation } from "./calendar-kind-registry";

/** Weekday-aligned rows: a month starting on Saturday needs 6 + 31. */
const PLANNER_ROWS = 37;
const WEEKDAY_LETTERS = ["S", "M", "T", "W", "T", "F", "S"] as const;
const MAX_RAILS = 5;
const COMPACT_RAILS = 3;
// The fixed columns (rails, weekday, day, bar, amount and their gaps) and the
// width of an average 11px name character.
const FIXED_COLUMNS_PX = 178;
const NAME_CHAR_PX = 5.7;
/** Below this a column drops its names and keeps the figures. */
const COMPACT_COLUMN_PX = 220;

type PlannerDay = {
  key: string;
  dayOfMonth: number;
  weekday: number;
  recorded: number;
  planned: number;
  overdue: boolean;
  /** Every record the day holds, ongoing ones included. */
  count: number;
  /** The day's own records, in name order; ongoing records are rails. */
  items: CalendarItem[];
  /** Per rail, its colour on the days the record covers. */
  rails: { key: string; color: string | null }[];
};

type PlannerMonth = {
  key: string;
  label: string;
  /** Rows before the 1st, so every Sunday shares a row across columns. */
  offset: number;
  days: PlannerDay[];
  recorded: number;
  planned: number;
  mealsCooked: number;
  tasksDone: number;
};

type PlannerLayout = {
  months: PlannerMonth[];
  /** The largest recorded or planned day, the spend bars' full width. */
  maxSpend: number;
  dayKeys: string[];
};

const isPlanned = (item: CalendarItem) =>
  item.kind === "expense" && item.future;
const spendOf = (item: CalendarItem) =>
  item.kind === "expense" || item.kind === "purchase"
    ? Math.abs(item.cost ?? 0)
    : 0;

/**
 * Name order: planned and overdue spend, the largest recorded spend, tasks,
 * plantings, meals, then the rest of the spend.
 */
function orderDayItems(items: CalendarItem[]): CalendarItem[] {
  const recorded = items.filter(
    (item) =>
      (item.kind === "expense" || item.kind === "purchase") && !isPlanned(item),
  );
  const largest = recorded.reduce<CalendarItem | null>(
    (top, item) => (!top || spendOf(item) > spendOf(top) ? item : top),
    null,
  );
  const rank = (item: CalendarItem) =>
    isPlanned(item)
      ? 0
      : item === largest
        ? 1
        : item.kind === "task"
          ? 2
          : item.kind === "planting"
            ? 3
            : item.kind === "meal"
              ? 4
              : item.kind === "expense" || item.kind === "purchase"
                ? 5
                : 6;
  return [...items].sort(
    (a, b) =>
      rank(a) - rank(b) ||
      spendOf(b) - spendOf(a) ||
      a.title.localeCompare(b.title),
  );
}

/** Months, their days and rails from the day index; rendering only reads it. */
function plannerLayout({
  start,
  end,
  items,
  summaries,
  today,
}: {
  start: string;
  end: string;
  items: readonly CalendarItem[];
  summaries: Record<string, CalendarDaySummary>;
  today: string;
}): PlannerLayout {
  const byKey = new Map(items.map((item) => [calendarItemKey(item), item]));
  const ongoing = items.filter(isOngoingItem);
  const ongoingKeys = new Set(ongoing.map(calendarItemKey));
  const rails = ongoing
    .map((item) => ({
      item,
      presentation: calendarItemPresentation(item, today),
    }))
    .sort(
      (a, b) =>
        b.presentation.event.priority - a.presentation.event.priority ||
        a.item.startDate.localeCompare(b.item.startDate),
    )
    .slice(0, MAX_RAILS);
  const monthTotals = new Map<string, { cooked: number; done: number }>();
  for (const item of items) {
    const month = item.startDate.slice(0, 7);
    const totals = monthTotals.get(month) ?? { cooked: 0, done: 0 };
    if (
      item.kind === "meal" &&
      fieldValueOf(item.source.fields.mealKind) === "cooked"
    )
      totals.cooked++;
    if (item.kind === "task" && item.status === "done") totals.done++;
    monthTotals.set(month, totals);
  }

  const months: PlannerMonth[] = [];
  const dayKeys: string[] = [];
  let maxSpend = 0;
  for (
    let monthStart = parsePlainDate(start);
    formatPlainDate(monthStart) < end;
    monthStart = addMonths(monthStart, 1)
  ) {
    const monthKey = formatPlainDate(monthStart).slice(0, 7);
    const days: PlannerDay[] = [];
    let recorded = 0;
    let planned = 0;
    for (let offset = 0; offset < getDaysInMonth(monthStart); offset++) {
      const date = addDays(monthStart, offset);
      const key = formatPlainDate(date);
      const summary = summaries[key];
      const own = (summary?.itemIds ?? []).flatMap((id) => {
        const item = byKey.get(id);
        return item && !ongoingKeys.has(id) ? [item] : [];
      });
      const dayRecorded = summary?.actualSpend ?? 0;
      const dayPlanned = summary?.plannedSpend ?? 0;
      recorded += dayRecorded;
      planned += dayPlanned;
      maxSpend = Math.max(maxSpend, Math.abs(dayRecorded), dayPlanned);
      dayKeys.push(key);
      days.push({
        key,
        dayOfMonth: offset + 1,
        weekday: date.getDay(),
        recorded: dayRecorded,
        planned: dayPlanned,
        overdue: dayPlanned > 0 && Boolean(today) && key < today,
        count: summary?.itemIds.length ?? 0,
        items: orderDayItems(own),
        rails: rails.map(({ item, presentation }) => ({
          key: calendarItemKey(item),
          color:
            item.startDate <= key && key < item.endDateExclusive
              ? presentation.event.color
              : null,
        })),
      });
    }
    const totals = monthTotals.get(monthKey);
    months.push({
      key: monthKey,
      label: formatCalendarDay(monthStart, "monthYearLong"),
      offset: monthStart.getDay(),
      days,
      recorded,
      planned,
      mealsCooked: totals?.cooked ?? 0,
      tasksDone: totals?.done ?? 0,
    });
  }
  return { months, maxSpend, dayKeys };
}

/** As many whole names as the budget holds; the first always shows. */
function fitNames(items: readonly CalendarItem[], budget: number) {
  const names: string[] = [];
  let used = 0;
  for (const [index, item] of items.entries()) {
    const name = isPlanned(item) ? `${item.title}, planned` : item.title;
    // Room for the " +N" that follows when names remain after this one.
    const suffix = index < items.length - 1 ? 4 : 0;
    if (names.length && used + name.length + suffix > budget) break;
    names.push(name);
    used += name.length + 3;
  }
  return { names, rest: items.length - names.length };
}

/** The planner's months and weekday rows, with static boxes for its figures. */
export function CalendarPlannerPlaceholder({
  start,
  end,
}: {
  start: string;
  end: string;
}) {
  const { months } = plannerLayout({
    start,
    end,
    items: [],
    summaries: {},
    today: "",
  });
  return (
    <div
      aria-busy="true"
      className="grid min-w-0 border text-xs"
      style={{
        gridTemplateColumns: `repeat(${months.length}, minmax(0, 1fr))`,
      }}
    >
      {months.map((month, monthIndex) => (
        <section
          key={month.key}
          aria-label={month.label}
          className={cn(
            "min-w-0",
            monthIndex < months.length - 1 && "border-e",
          )}
        >
          <header className="flex h-10 min-w-0 flex-col justify-center gap-1 border-b px-2">
            <span className="truncate text-sm font-semibold">
              {month.label}
            </span>
            <Skeleton className="h-3 w-28 max-w-full" />
          </header>
          {Array.from({ length: PLANNER_ROWS }, (_, row) => {
            const day = month.days[row - month.offset];
            return (
              <div
                key={row}
                aria-hidden
                className={cn(
                  "grid h-[17px] min-w-0 items-center gap-x-1 border-s-2 border-s-transparent",
                  row % 7 === 0 && "border-t",
                )}
                style={{
                  gridTemplateColumns: `${MAX_RAILS * 5 + 3}px 12px 18px minmax(0, 1fr)`,
                }}
              >
                <span />
                <span className="text-muted-foreground/60">
                  {WEEKDAY_LETTERS[row % 7]}
                </span>
                {day && (
                  <>
                    <span className="text-right font-mono font-semibold tabular-nums">
                      {day.dayOfMonth}
                    </span>
                    <Skeleton className="h-1.5 w-3/5" />
                  </>
                )}
              </div>
            );
          })}
        </section>
      ))}
    </div>
  );
}

/**
 * Three months to a year as one column per month and one row per day. Rows
 * align by weekday, so Sundays share a rule across columns; ongoing records
 * run down the left as rails.
 */
export function CalendarPlanner({
  start,
  end,
  items,
  summaries,
  today,
  selectedDay,
  onDayChange,
  onInspect,
}: {
  /** First active day, a plain date. */
  start: string;
  /** Exclusive end, a plain date. */
  end: string;
  items: readonly CalendarItem[];
  summaries: Record<string, CalendarDaySummary>;
  today: string;
  selectedDay?: string;
  onDayChange: (day?: string) => void;
  onInspect: (item: CalendarItem) => void;
}) {
  const layout = useMemo(
    () => plannerLayout({ start, end, items, summaries, today }),
    [start, end, items, summaries, today],
  );
  const [width, setWidth] = useState(0);
  const measure = useCallback((node: HTMLDivElement | null) => {
    if (!node) return;
    const observer = new ResizeObserver(([entry]) => {
      if (entry) setWidth(entry.contentRect.width);
    });
    observer.observe(node);
    return () => observer.disconnect();
  }, []);
  const columnWidth = layout.months.length
    ? width / layout.months.length
    : width;
  const compact = columnWidth < COMPACT_COLUMN_PX;
  const budget = Math.max(
    10,
    Math.floor((columnWidth - FIXED_COLUMNS_PX) / NAME_CHAR_PX),
  );
  const railCount = Math.min(
    compact ? COMPACT_RAILS : MAX_RAILS,
    layout.months[0]?.days[0]?.rails.length ?? 0,
  );

  const dayPopover = useMemo(() => createPopoverHandle<string>(), []);
  const triggerPrefix = useId();
  const triggerId = (key: string) => `${triggerPrefix}${key}`;
  const buttons = useRef(new Map<string, HTMLElement>());
  const [focusedDay, setFocusedDay] = useState<string>();
  const firstDay = layout.dayKeys[0] ?? start;
  const lastDay = layout.dayKeys.at(-1) ?? start;
  const inView = (key?: string): key is string =>
    Boolean(key) && key! >= firstDay && key! <= lastDay;
  const openDay = inView(selectedDay) ? selectedDay : undefined;
  const tabDay = inView(focusedDay)
    ? focusedDay
    : inView(today)
      ? today
      : firstDay;
  const openDayItems = useMemo(() => {
    if (!openDay) return [];
    const byKey = new Map(items.map((item) => [calendarItemKey(item), item]));
    return (summaries[openDay]?.itemIds ?? []).flatMap((id) => {
      const item = byKey.get(id);
      return item ? [item] : [];
    });
  }, [items, openDay, summaries]);
  const openSummary = openDay ? summaries[openDay] : undefined;

  const move = (key: string, event: React.KeyboardEvent, row: number) => {
    const month = layout.months.findIndex((entry) => key.startsWith(entry.key));
    const target =
      event.key === "ArrowDown"
        ? formatPlainDate(addDays(parsePlainDate(key), 1))
        : event.key === "ArrowUp"
          ? formatPlainDate(addDays(parsePlainDate(key), -1))
          : event.key === "ArrowRight" || event.key === "ArrowLeft"
            ? (() => {
                // The same row in the next or previous month: the same
                // weekday, clamped into that month's days.
                const next =
                  layout.months[month + (event.key === "ArrowRight" ? 1 : -1)];
                if (!next) return undefined;
                const index = Math.min(
                  Math.max(row - next.offset, 0),
                  next.days.length - 1,
                );
                return next.days[index]?.key;
              })()
            : event.key === "Home"
              ? firstDay
              : event.key === "End"
                ? lastDay
                : undefined;
    if (target === undefined) return;
    event.preventDefault();
    buttons.current.get(target)?.focus();
  };

  const gridTemplateColumns = compact
    ? `${railCount * 4 + 2}px 10px 16px minmax(0, 1fr) 40px`
    : `${MAX_RAILS * 5 + 3}px 12px 18px 46px 52px minmax(0, 1fr)`;

  return (
    <div
      ref={measure}
      data-testid="calendar-planner"
      className="grid min-w-0 border text-xs"
      style={{
        gridTemplateColumns: `repeat(${layout.months.length}, minmax(0, 1fr))`,
      }}
    >
      {layout.months.map((month, monthIndex) => (
        <section
          key={month.key}
          aria-label={month.label}
          className={cn(
            "min-w-0",
            monthIndex < layout.months.length - 1 && "border-e",
          )}
        >
          <header className="flex h-10 min-w-0 flex-col justify-center border-b px-2">
            <span className="truncate text-sm font-semibold">
              {month.label}
            </span>
            <span className="truncate font-mono text-xs text-muted-foreground tabular-nums">
              {[
                formatCompactCurrency(month.recorded),
                month.planned
                  ? `${formatCompactCurrency(month.planned)} planned`
                  : null,
                `${month.mealsCooked} cooked`,
                `${month.tasksDone} done`,
              ]
                .filter(Boolean)
                .join(" · ")}
            </span>
          </header>
          {Array.from({ length: PLANNER_ROWS }, (_, row) => {
            const day = month.days[row - month.offset];
            const sunday = row % 7 === 0;
            const rowClassName = cn(
              // The start edge is reserved on every row so today's primary
              // edge does not shift its columns.
              "grid h-[17px] w-full min-w-0 items-center gap-x-1 border-s-2 border-s-transparent whitespace-nowrap",
              sunday && "border-t",
            );
            if (!day)
              return (
                <div
                  key={`blank-${row}`}
                  aria-hidden
                  className={rowClassName}
                  style={{ gridTemplateColumns }}
                >
                  <span />
                  <span className="text-muted-foreground/60">
                    {WEEKDAY_LETTERS[row % 7]}
                  </span>
                </div>
              );
            const spend = day.recorded || day.planned;
            const barWidth = layout.maxSpend
              ? Math.max(6, Math.sqrt(Math.abs(spend) / layout.maxSpend) * 100)
              : 0;
            const { names, rest } = compact
              ? { names: [], rest: day.items.length }
              : fitNames(day.items, budget);
            const label = formatCalendarDay(day.key, "weekdayLongMonthDay");
            return (
              <PopoverTrigger
                key={day.key}
                handle={dayPopover}
                id={triggerId(day.key)}
                payload={day.key}
                ref={(node: HTMLElement | null) => {
                  if (node) buttons.current.set(day.key, node);
                  else buttons.current.delete(day.key);
                }}
                tabIndex={day.key === tabDay ? 0 : -1}
                onFocus={() => setFocusedDay(day.key)}
                onKeyDown={(event) => move(day.key, event, row)}
                onClick={() => onDayChange(day.key)}
                aria-label={`${label}, ${day.count} events`}
                aria-current={day.key === today ? "date" : undefined}
                className={cn(
                  rowClassName,
                  "cursor-pointer text-left outline-none hover:bg-muted focus-visible:z-10 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring",
                  day.key === today && "border-s-primary bg-primary/6",
                  day.key === openDay && "bg-muted",
                )}
                style={{ gridTemplateColumns }}
              >
                <span aria-hidden className="flex h-full gap-0.5 ps-0.5">
                  {day.rails.slice(0, railCount).map((rail) => (
                    <i
                      key={rail.key}
                      className="block h-full w-0.5"
                      style={{ backgroundColor: rail.color ?? "transparent" }}
                    />
                  ))}
                </span>
                <span aria-hidden className="text-muted-foreground/60">
                  {WEEKDAY_LETTERS[day.weekday]}
                </span>
                <span className="text-right font-mono font-semibold tabular-nums">
                  {day.dayOfMonth}
                </span>
                <span
                  aria-hidden
                  className="flex h-1.5 overflow-hidden rounded-[1px] bg-muted"
                >
                  {spend !== 0 && (
                    <i
                      className={cn(
                        "block h-full",
                        day.recorded
                          ? "bg-foreground/40"
                          : "outline outline-1 -outline-offset-1 outline-warning",
                      )}
                      style={{ width: `${barWidth}%` }}
                    />
                  )}
                </span>
                <span
                  className={cn(
                    "truncate text-right font-mono tabular-nums",
                    !day.recorded &&
                      (day.overdue ? "text-destructive" : "text-warning-ink"),
                  )}
                >
                  {spend !== 0 && (
                    <>
                      <span className="sr-only">
                        {day.recorded ? "Recorded spend " : "Planned spend "}
                      </span>
                      {formatCompactCurrency(spend)}
                    </>
                  )}
                </span>
                {!compact && (
                  <span className="flex min-w-0 gap-1">
                    {/* Only the first name can be clipped; the count stays. */}
                    <span className="min-w-0 truncate">
                      {names.join(" · ")}
                    </span>
                    {rest > 0 && (
                      <span className="shrink-0 text-muted-foreground">
                        +{rest}
                      </span>
                    )}
                  </span>
                )}
              </PopoverTrigger>
            );
          })}
        </section>
      ))}
      <Popover
        handle={dayPopover}
        open={Boolean(openDay)}
        triggerId={openDay ? triggerId(openDay) : null}
        onOpenChange={(open, details) => {
          if (open) return;
          const key = openDay;
          onDayChange(undefined);
          // The content unmounts with the selection, so Escape hands focus
          // back to the day itself; other closes leave focus where it went.
          if (key && details.reason === "escape-key")
            buttons.current.get(key)?.focus();
        }}
      >
        {openDay && (
          <PopoverContent
            align="start"
            side="right"
            className="max-h-[min(28rem,80dvh)] w-96 overflow-y-auto"
            finalFocus={false}
          >
            <PopoverHeader>
              <PopoverTitle>
                {formatCalendarDay(openDay, "weekdayLongMonthDay")}
              </PopoverTitle>
              <span className="text-xs text-muted-foreground">
                {openDayItems.length
                  ? [
                      `${openDayItems.length} events`,
                      openSummary?.actualSpend
                        ? `${formatCurrency(openSummary.actualSpend)} recorded`
                        : null,
                      openSummary?.plannedSpend
                        ? `${formatCurrency(openSummary.plannedSpend)} planned`
                        : null,
                    ]
                      .filter(Boolean)
                      .join(" · ")
                  : "No events on this date."}
              </span>
            </PopoverHeader>
            <CalendarDayList
              items={openDayItems}
              renderItem={(item) => (
                <button
                  type="button"
                  className={calendarDayLineClassName}
                  onClick={() => {
                    onDayChange(undefined);
                    onInspect(item);
                  }}
                >
                  <CalendarItemPresentation item={item} variant="row" />
                </button>
              )}
            />
          </PopoverContent>
        )}
      </Popover>
    </div>
  );
}
