import type {
  CoachingDailyStateOut,
  DayCompletenessKind,
} from "@cubby/schemas/coaching";
import { useMemo } from "react";

import { formatCalendarDay } from "~/lib/date-format";
import { plainDateDaysBetween, shiftPlainDate } from "~/lib/household-date";
import { formatCount } from "~/lib/number-format";
import {
  ActivityCalendarCard,
  type ActivityDay,
  type ActivityDayState,
} from "~/ui/data-ink/activity-calendar-card";

const COVERAGE_DAYS = 84;

const COMPLETENESS_LABEL: Record<DayCompletenessKind, string> = {
  complete: "complete",
  fasting: "explicit fasting (0 kcal)",
  partial: "partial",
  uncertain: "uncertain",
  untracked: "not logged",
};

const COVERAGE_COUNT: Record<
  Exclude<DayCompletenessKind, "untracked">,
  number
> = {
  fasting: 1,
  partial: 2,
  uncertain: 2,
  complete: 3,
};

function formatCoverageCount(count: number): string {
  if (count === COVERAGE_COUNT.fasting) return "Explicit fasting (0 kcal)";
  if (count === COVERAGE_COUNT.partial) return "Partial / uncertain";
  if (count === COVERAGE_COUNT.complete) return "Complete";
  return "Not logged";
}

export interface LoggingCoverage {
  from: string;
  to: string;
  days: ActivityDay[];
  dayStates: Map<string, ActivityDayState>;
  logged: number;
  complete: number;
  fasting: number;
  status: Map<string, DayCompletenessKind | "missing">;
}

/** Up to twelve weeks of available intake logging ending at `asOfDate`. A day counts as
 * logged when the coaching replay holds an intake total (or an explicit
 * fasting day). Unlogged/untracked days are marked `missing` so they render
 * distinctly from explicit fasting. */
export function loggingCoverage(
  series: readonly CoachingDailyStateOut[],
  asOfDate: string,
  dateFrom?: string,
): LoggingCoverage {
  const to = asOfDate;
  const earliest = shiftPlainDate(asOfDate, 1 - COVERAGE_DAYS);
  const from = dateFrom && dateFrom > earliest ? dateFrom : earliest;
  const status = new Map<string, DayCompletenessKind | "missing">();
  const dayStates = new Map<string, ActivityDayState>();
  const days: ActivityDay[] = [];
  let logged = 0;
  let complete = 0;
  let fasting = 0;
  for (const day of series) {
    if (day.date < from || day.date > to) continue;
    const isFasting = day.dayCompleteness === "fasting";
    const hasIntake = day.intakeKcal !== null || isFasting;
    const kind = hasIntake ? day.dayCompleteness : "missing";
    status.set(day.date, kind);
    if (!hasIntake || kind === "untracked" || kind === "missing") {
      dayStates.set(day.date, "missing");
      continue;
    }
    logged++;
    if (isFasting) {
      fasting++;
      complete++;
      dayStates.set(day.date, "observed");
      days.push({ date: day.date, count: COVERAGE_COUNT.fasting });
    } else if (kind === "complete") {
      complete++;
      dayStates.set(day.date, "observed");
      days.push({ date: day.date, count: COVERAGE_COUNT.complete });
    } else if (kind === "partial") {
      dayStates.set(day.date, "partial");
      days.push({ date: day.date, count: COVERAGE_COUNT.partial });
    } else {
      dayStates.set(day.date, "estimated");
      days.push({ date: day.date, count: COVERAGE_COUNT.uncertain });
    }
  }
  return { from, to, days, dayStates, logged, complete, fasting, status };
}

export function LoggingCoverageCalendar({
  series,
  asOfDate,
  dateFrom,
}: {
  series: readonly CoachingDailyStateOut[];
  asOfDate: string;
  dateFrom?: string;
}) {
  const coverage = useMemo(
    () => loggingCoverage(series, asOfDate, dateFrom),
    [series, asOfDate, dateFrom],
  );
  const describe = (day: ActivityDay) => {
    const kind = coverage.status.get(day.date);
    const label =
      kind && kind !== "missing" ? COMPLETENESS_LABEL[kind] : "not logged";
    return `${formatCalendarDay(day.date, "dateShort")} · ${label}`;
  };
  const dayCount = plainDateDaysBetween(coverage.from, coverage.to) + 1;
  const meta = [
    dayCount === COVERAGE_DAYS ? `Last ${COVERAGE_DAYS / 7} weeks` : null,
    `${formatCount(coverage.logged)} of ${formatCount(dayCount)} days logged`,
    `${formatCount(coverage.complete)} complete`,
    coverage.fasting > 0 ? `${formatCount(coverage.fasting)} fasting` : null,
  ]
    .filter(Boolean)
    .join(" · ");
  return (
    <ActivityCalendarCard
      days={coverage.days}
      dayStates={coverage.dayStates}
      treatUnlistedAsMissing
      missingLabel="Not logged"
      fixedLevels
      legendItems={[
        {
          key: "not-logged",
          label: "Not logged",
          fill: "transparent",
          stroke: "var(--border)",
          dashed: true,
        },
        {
          key: "fasting",
          label: "Explicit fasting",
          fill: "var(--chart-seq-1)",
        },
        {
          key: "partial",
          label: "Partial / uncertain",
          fill: "var(--chart-seq-2)",
          stroke: "var(--muted-foreground)",
          dashed: true,
        },
        {
          key: "complete",
          label: "Complete",
          fill: "var(--chart-seq-3)",
        },
      ]}
      weekStart={0}
      from={coverage.from}
      to={coverage.to}
      title="Meal logging coverage"
      meta={meta}
      rowsLabel="Logged days"
      formatCount={formatCoverageCount}
      describeDay={describe}
      footer="Coverage, not a streak. Dashed outline = not logged; solid fill = logged (explicit fasting stays distinct from unlogged days); dashed border = partial or uncertain."
    />
  );
}
