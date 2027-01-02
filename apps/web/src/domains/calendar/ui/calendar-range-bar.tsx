import {
  type CalendarDayTotals,
  calendarRangeTotals,
} from "@cubby/schemas/calendar";
import { countLabel } from "@cubby/schemas/values/pluralize";
import { fillCopy, SHARED_COPY } from "@cubby/schemas/values/shared-copy";
import { useRef } from "react";
import { createPortal } from "react-dom";

import { formatCalendarDay } from "~/lib/date-format";
import { useScopedHotkeys } from "~/lib/hooks/use-scoped-hotkeys";
import { shiftPlainDate } from "~/lib/household-date";
import { formatCurrency } from "~/lib/number-format";
import { CloseIcon } from "~/ui/icons/close.gen";
import { Button } from "~/ui/primitives/button";

import type { CalendarDayRange } from "./calendar-day-interaction";
import { householdCalendarDate } from "./calendar-period";

/** Every plain date from `start`, up to the exclusive end. */
export function calendarDaysBetween(
  start: string,
  endExclusive: string,
): string[] {
  const days: string[] = [];
  for (let day = start; day < endExclusive; day = shiftPlainDate(day, 1))
    days.push(day);
  return days;
}

/** Every plain date from `start` to `end`, inclusive. */
export function calendarRangeDays({ start, end }: CalendarDayRange): string[] {
  return calendarDaysBetween(start, shiftPlainDate(end, 1));
}

/**
 * The range as words: "Dec 3 – Dec 9", or one day alone. A selection across
 * New Year names both years ("Dec 29, 2026 – Jan 2, 2027").
 */
export function calendarRangeLabel({ start, end }: CalendarDayRange): string {
  const preset =
    start.slice(0, 4) === end.slice(0, 4) ? "monthDay" : "dateShort";
  const first = formatCalendarDay(householdCalendarDate(start), preset);
  if (start === end) return first;
  return `${first} – ${formatCalendarDay(householdCalendarDate(end), preset)}`;
}

/**
 * The selected days' totals from the server's day figures (a rich summary or
 * a compact overview day): how many days, what was spent and planned, the
 * meals logged on days up to today, and days that show completed tasks.
 */
export function calendarRangeSummary(
  range: CalendarDayRange,
  summaries: Readonly<Record<string, CalendarDayTotals>>,
  today: string,
): string {
  const days = calendarRangeDays(range);
  const totals = calendarRangeTotals(
    days.flatMap((day) => {
      const summary = summaries[day];
      return summary ? [{ day, totals: summary }] : [];
    }),
    today,
  );
  const copy = SHARED_COPY.calendarRange;
  const parts = [countLabel(days.length, "day")];
  if (totals.actualSpend)
    parts.push(
      fillCopy(copy.spent, { amount: formatCurrency(totals.actualSpend) }),
    );
  if (totals.plannedSpend)
    parts.push(
      fillCopy(copy.planned, { amount: formatCurrency(totals.plannedSpend) }),
    );
  parts.push(
    fillCopy(copy.mealsLogged, {
      meals: countLabel(totals.loggedMealCount, "meal"),
    }),
    totals.completedTaskDays > 0
      ? fillCopy(copy.completedTasks, {
          days: countLabel(totals.completedTaskDays, "day"),
        })
      : copy.noCompletedTasks,
  );
  return parts.join(" · ");
}

/**
 * The bar a range of days raises, floating at the bottom of the space the
 * inspector leaves: the range, its totals, and what to do with it. Grids
 * mount one per `CalendarDayInteractionProvider` range; Esc or × clears it.
 */
export function CalendarRangeBar({
  range,
  summaries,
  today,
  onPlanMeals,
  onNewProject,
  onOpenAsList,
  openLabel = "Open as list",
  onClear,
}: {
  range: CalendarDayRange;
  summaries: Readonly<Record<string, CalendarDayTotals>>;
  today: string;
  onPlanMeals?: () => void;
  onNewProject?: () => void;
  onOpenAsList?: () => void;
  /** What opening the range in the inspector is called on this surface. */
  openLabel?: string;
  onClear: () => void;
}) {
  const label = calendarRangeLabel(range);
  const ref = useRef<HTMLElement>(null);
  // Esc in the bar clears it; Esc in the grid is the cell's to take.
  useScopedHotkeys(
    (event) => {
      if (event.key !== "Escape") return false;
      onClear();
      return true;
    },
    { scopeRef: ref },
  );
  return createPortal(
    <section
      ref={ref}
      aria-label="Selected days"
      data-calendar-range-bar=""
      className="fixed bottom-4 z-40 flex max-w-[calc(100vw-2rem)] -translate-x-1/2 flex-wrap items-center gap-x-3 gap-y-1.5 rounded-sheet border border-hairline-strong bg-sheet py-1.5 ps-3.5 pe-1.5 text-sm text-foreground shadow-overlay transition-[opacity,translate] duration-(--brand-motion-standard) ease-cozy starting:translate-y-2 starting:opacity-0 motion-reduce:starting:translate-y-0 print:hidden"
      style={{
        left: "calc((100vw - var(--floating-inspector-toast-inset, 0px)) / 2)",
      }}
    >
      <output aria-live="polite" className="flex min-w-0 items-baseline gap-2">
        <span className="font-medium whitespace-nowrap text-foreground-strong">
          {label}
        </span>
        <span className="font-mono text-xs text-muted-foreground tabular-nums">
          {calendarRangeSummary(range, summaries, today)}
        </span>
      </output>
      <span className="flex items-center gap-1 pointer-coarse:gap-2">
        {onPlanMeals ? (
          <Button
            type="button"
            size="xs"
            mobileSize="touch"
            onClick={onPlanMeals}
          >
            Plan meals…
          </Button>
        ) : null}
        {onNewProject ? (
          <Button
            type="button"
            size="xs"
            variant="outline"
            mobileSize="touch"
            onClick={onNewProject}
          >
            New project…
          </Button>
        ) : null}
        {onOpenAsList ? (
          <Button
            type="button"
            size="xs"
            variant="outline"
            mobileSize="touch"
            onClick={onOpenAsList}
          >
            {openLabel}
          </Button>
        ) : null}
        <Button
          type="button"
          size="icon-xs"
          variant="ghost"
          mobileSize="touch"
          aria-label="Clear selected days"
          aria-keyshortcuts="Escape"
          title="Clear selection (Esc)"
          onClick={onClear}
        >
          <CloseIcon />
        </Button>
      </span>
    </section>,
    document.body,
  );
}
