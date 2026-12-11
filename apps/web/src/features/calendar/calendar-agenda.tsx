import {
  type CalendarDaySummary,
  type CalendarItem,
  calendarItemKey,
  sumCalendarDays,
} from "@cubby/schemas/calendar";
import { fieldValueOf } from "@cubby/schemas/field-envelope";
import { MEAL_TYPE_LABELS } from "@cubby/schemas/meal-classification";
import { PlusIcon } from "@phosphor-icons/react/dist/csr/Plus";
import { cn } from "cn";
import { addDays, format, parseISO } from "date-fns";
import { Fragment, type ReactNode } from "react";

import { formatCalendarDay } from "~/lib/date-format";
import { shiftPlainDate } from "~/lib/household-date";
import { formatCurrency } from "~/lib/number-format";
import { EmptyState } from "~/ui/primitives/empty-state";
import {
  DisclosureBody,
  DisclosureRoot,
  DisclosureTrigger,
} from "~/ui/surfaces/disclosure";
import { Panel } from "~/ui/surfaces/panel";

import { CalendarDayList } from "./calendar-day-list";
import { CalendarItemPresentation } from "./calendar-item-row";
import { calendarRangeLabel } from "./calendar-range-bar";

/**
 * The phone form of the planning calendar.
 *
 * A seven-column month grid at 375px gives each day about 50px of width, which
 * is not a calendar so much as a rumor of one. The agenda trades the shape of
 * the month for legibility: the same items, in date order, as ruled rows —
 * DESIGN.md's "repeated records use bordered or zebra-striped rows", not a
 * stack of padded cards.
 *
 * Built app-side rather than into the month/week event renderers. Every item is
 * a date-only span with no recurrence, so a separate generic agenda engine
 * would earn nothing. Reusing `CalendarItemLink` also means a row can't drift
 * from the one the day drawer draws.
 */

/** Days carry items; empty days collapse into a single line between them. */
type AgendaGroup = { day: string; items: CalendarItem[] };

export const groupItemsByDay = (
  items: readonly CalendarItem[],
  includesDay: (item: CalendarItem, day: string) => boolean,
  range?: { startDate: string; endDateExclusive: string },
  includeEmptyDays = false,
): AgendaGroup[] => {
  const days = new Set<string>();
  if (range && includeEmptyDays) {
    const end = parseISO(range.endDateExclusive);
    for (
      let cursor = parseISO(range.startDate);
      cursor < end;
      cursor = addDays(cursor, 1)
    ) {
      days.add(format(cursor, "yyyy-MM-dd"));
    }
  }
  for (const item of items) {
    // A long-running project can begin years before the month being viewed.
    // The phone agenda is an in-range reading of the current month, not an
    // unbounded chronological history: anchor its first visible row to the
    // first day this item occupies inside the active range.
    if (range) {
      const firstVisible =
        item.startDate < range.startDate ? range.startDate : item.startDate;
      if (
        firstVisible >= range.startDate &&
        firstVisible < range.endDateExclusive &&
        item.endDateExclusive > range.startDate
      ) {
        days.add(firstVisible);
      }
    } else {
      days.add(item.startDate);
    }
  }

  return [...days]
    .sort((a, b) => a.localeCompare(b))
    .map((day) => ({
      day,
      // Not `startDate === day`: a multi-day task or project span belongs to
      // every day it covers, the same rule the month grid paints by.
      items: items.filter((item) => includesDay(item, day)),
    }));
};

const PLAN_AHEAD_DAYS = 14;

/** Whether a day gets a "+ Plan dinner" slot: today or within two weeks, with no dinner yet. */
export function offersPlanDinner(
  day: string,
  today: string,
  summary: CalendarDaySummary | undefined,
) {
  return (
    summary !== undefined &&
    summary.dinnerCount === 0 &&
    day >= today &&
    day < shiftPlainDate(today, PLAN_AHEAD_DAYS)
  );
}

const SLOT_TYPES = ["lunch", "dinner"] as const;
type SlotType = (typeof SLOT_TYPES)[number];

const slotOf = (item: CalendarItem): SlotType | null => {
  if (item.kind !== "meal") return null;
  const type = fieldValueOf(item.source.fields.mealType);
  return type === "lunch" || type === "dinner" ? type : null;
};

const rowClassName =
  "flex min-h-11 w-full min-w-0 items-center rounded-sm px-1 text-left outline-none hover:bg-well/60 focus-visible:ring-2 focus-visible:ring-primary focus-visible:ring-inset";

/**
 * The phone calendar: one section per day, lunch and dinner in fixed slots,
 * then the day's other records. Days before today fold behind "Earlier", so
 * the agenda opens on today; Today leads with the late block the read rolled
 * onto it. A day's header opens it in the sheet; a record opens under it.
 */
export function CalendarAgenda({
  items,
  includesDay,
  range,
  today,
  summaries,
  lateKeys,
  lateOverflow,
  showAllDays,
  onPlanDinner,
  onDayClick,
  onInspect,
  emptyMessage,
}: {
  items: readonly CalendarItem[];
  includesDay: (item: CalendarItem, day: string) => boolean;
  /** The period being viewed. */
  range: { startDate: string; endDateExclusive: string };
  today: string;
  summaries: Readonly<Record<string, CalendarDaySummary>>;
  /** Keys of the late records the read rolled onto today. */
  lateKeys: ReadonlySet<string>;
  /** Late records the read left out. */
  lateOverflow: number;
  /** Week and 2 weeks show every day, even an empty one. */
  showAllDays: boolean;
  /** Absent when meals are not shown. */
  onPlanDinner?: (day: string) => void;
  onDayClick: (day: string) => void;
  onInspect: (item: CalendarItem, day: string) => void;
  emptyMessage: ReactNode;
}) {
  const days: { day: string; items: CalendarItem[] }[] = [];
  for (
    let day = range.startDate;
    day < range.endDateExclusive;
    day = shiftPlainDate(day, 1)
  ) {
    const dayItems = items.filter((item) => includesDay(item, day));
    const shown =
      dayItems.length > 0 ||
      day === today ||
      showAllDays ||
      (onPlanDinner !== undefined &&
        offersPlanDinner(day, today, summaries[day]));
    if (shown) days.push({ day, items: dayItems });
  }
  const planAhead =
    onPlanDinner !== undefined &&
    days.some(({ day }) => offersPlanDinner(day, today, summaries[day]));
  if (
    lateOverflow === 0 &&
    !planAhead &&
    days.every(({ items: dayItems }) => dayItems.length === 0)
  )
    return <EmptyState size="inline">{emptyMessage}</EmptyState>;

  const holdsToday = range.startDate <= today && today < range.endDateExclusive;
  const earlier = holdsToday ? days.filter(({ day }) => day < today) : [];
  const ahead = holdsToday ? days.filter(({ day }) => day >= today) : days;
  const section = ({ day, items: dayItems }: (typeof days)[number]) => (
    <AgendaDay
      key={day}
      day={day}
      items={dayItems}
      today={today}
      summary={summaries[day]}
      lateKeys={lateKeys}
      lateOverflow={day === today ? lateOverflow : 0}
      onPlanDinner={onPlanDinner}
      onDayClick={onDayClick}
      onInspect={onInspect}
    />
  );

  return (
    <div data-slot="calendar-agenda" className="flex min-w-0 flex-col gap-2">
      {earlier.length > 0 && (
        <DisclosureRoot
          state={{}}
          className="rounded-sheet border bg-sheet px-2"
        >
          <DisclosureTrigger className="w-full text-xs">
            <span className="flex min-w-0 items-baseline gap-2">
              <span className="font-medium text-foreground">Earlier</span>
              <span className="text-muted-foreground">
                {calendarRangeLabel({
                  start: range.startDate,
                  end: shiftPlainDate(today, -1),
                })}
              </span>
              <EarlierTotals
                days={earlier.map(({ day }) => day)}
                summaries={summaries}
              />
            </span>
          </DisclosureTrigger>
          <DisclosureBody className="pb-1">
            {earlier.map(section)}
          </DisclosureBody>
        </DisclosureRoot>
      )}
      <Panel tone="default" flush>
        {ahead.map(section)}
      </Panel>
    </div>
  );
}

/** What the folded days hold: tasks done and money spent. */
function EarlierTotals({
  days,
  summaries,
}: {
  days: readonly string[];
  summaries: Readonly<Record<string, CalendarDaySummary>>;
}) {
  const total = sumCalendarDays(
    days.flatMap((day) => {
      const summary = summaries[day];
      return summary ? [summary] : [];
    }),
  );
  const done = total.taskCount - total.openTaskCount;
  const parts = [
    done > 0 ? `${done} done` : null,
    total.actualSpend ? formatCurrency(total.actualSpend) : null,
  ].filter(Boolean);
  if (parts.length === 0) return null;
  return (
    <span className="ms-auto font-mono text-2xs text-muted-foreground tabular-nums">
      {parts.join(" · ")}
    </span>
  );
}

function AgendaDay({
  day,
  items,
  today,
  summary,
  lateKeys,
  lateOverflow,
  onPlanDinner,
  onDayClick,
  onInspect,
}: {
  day: string;
  items: readonly CalendarItem[];
  today: string;
  summary: CalendarDaySummary | undefined;
  lateKeys: ReadonlySet<string>;
  lateOverflow: number;
  onPlanDinner?: (day: string) => void;
  onDayClick: (day: string) => void;
  onInspect: (item: CalendarItem, day: string) => void;
}) {
  const isToday = day === today;
  const slotted = SLOT_TYPES.map((type) => ({
    type,
    meals: items.filter((item) => slotOf(item) === type),
  }));
  const planDinner =
    onPlanDinner && offersPlanDinner(day, today, summary)
      ? () => onPlanDinner(day)
      : undefined;
  const late = items.filter((item) => lateKeys.has(calendarItemKey(item)));
  const rest = items.filter(
    (item) => slotOf(item) === null && !lateKeys.has(calendarItemKey(item)),
  );
  const row = (item: CalendarItem) => (
    <button
      type="button"
      className={rowClassName}
      onClick={() => onInspect(item, day)}
    >
      <CalendarItemPresentation item={item} variant="brief" />
    </button>
  );
  const empty = items.length === 0 && !planDinner && lateOverflow === 0;
  return (
    <section
      data-day={day}
      aria-label={formatCalendarDay(day, "weekdayMonthDay")}
      className="border-b last:border-b-0"
    >
      <h3 className="border-b bg-well text-xs">
        <button
          type="button"
          className="flex min-h-11 w-full items-center gap-2 px-2 text-left font-medium outline-none hover:bg-muted-foreground/5 focus-visible:ring-2 focus-visible:ring-primary focus-visible:ring-inset"
          onClick={() => onDayClick(day)}
        >
          {isToday && (
            <span className="rounded-chip bg-primary px-1.5 py-0.5 text-2xs text-primary-foreground">
              Today
            </span>
          )}
          <span>
            {formatCalendarDay(day, isToday ? "monthDay" : "weekdayMonthDay")}
          </span>
        </button>
      </h3>
      <div className="flex min-w-0 flex-col px-1 py-1">
        {slotted.map(({ type, meals }) =>
          meals.length > 0 || (type === "dinner" && planDinner) ? (
            <div
              key={type}
              className="grid min-w-0 grid-cols-[4rem_minmax(0,1fr)] items-start"
            >
              <span className="flex min-h-11 items-center px-1 text-2xs font-medium tracking-wide text-muted-foreground uppercase">
                {MEAL_TYPE_LABELS[type]}
              </span>
              <span className="flex min-w-0 flex-col">
                {meals.map((meal) => (
                  <Fragment key={calendarItemKey(meal)}>{row(meal)}</Fragment>
                ))}
                {meals.length === 0 && planDinner && (
                  <PlanDinnerButton onClick={planDinner} />
                )}
              </span>
            </div>
          ) : null,
        )}
        {late.map((item) => (
          <Fragment key={calendarItemKey(item)}>{row(item)}</Fragment>
        ))}
        {lateOverflow > 0 && (
          <button
            type="button"
            className="flex min-h-11 items-center px-2 text-xs font-medium text-urgency outline-none hover:underline focus-visible:ring-2 focus-visible:ring-primary"
            onClick={() => onDayClick(day)}
          >
            +{lateOverflow} more late
          </button>
        )}
        <CalendarDayList items={rest} renderItem={row} />
        {empty && (
          <span className="px-2 py-2 text-xs text-muted-foreground">
            Nothing planned
          </span>
        )}
      </div>
    </section>
  );
}

/** An empty dinner on today or ahead: a dashed slot that plans one. */
export function PlanDinnerButton({
  onClick,
  compact = false,
}: {
  onClick: () => void;
  /** A grid line rather than a phone touch target. */
  compact?: boolean;
}) {
  return (
    <button
      type="button"
      data-slot="calendar-plan-dinner"
      className={cn(
        "flex w-full min-w-0 shrink-0 items-center gap-1 rounded-sm border border-dashed border-hairline-strong px-1.5 text-start text-muted-foreground outline-none hover:border-(--brand-domain-cook) hover:text-foreground focus-visible:ring-2 focus-visible:ring-primary",
        compact ? "h-5 text-2xs" : "min-h-11 text-xs",
      )}
      onClick={(event) => {
        event.stopPropagation();
        onClick();
      }}
    >
      <PlusIcon className="size-3 shrink-0" aria-hidden />
      Plan dinner
    </button>
  );
}
