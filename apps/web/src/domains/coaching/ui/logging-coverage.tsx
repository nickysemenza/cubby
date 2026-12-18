import type {
  CoachingDailyStateOut,
  DayCompletenessKind,
} from "@cubby/schemas/coaching";
import { addDays } from "date-fns";
import { useMemo } from "react";

import { formatCalendarDay } from "~/lib/date-format";
import { formatCount } from "~/lib/number-format";
import { formatPlainDate, parsePlainDate } from "~/lib/plain-date";
import {
  ActivityCalendarCard,
  type ActivityDay,
} from "~/ui/data-ink/activity-calendar-card";

const COVERAGE_DAYS = 84;

const COMPLETENESS_LABEL: Record<DayCompletenessKind, string> = {
  complete: "complete",
  fasting: "fasting",
  partial: "partial",
  uncertain: "uncertain",
  untracked: "untracked",
};

export interface LoggingCoverage {
  from: string;
  to: string;
  days: ActivityDay[];
  logged: number;
  complete: number;
  status: Map<string, DayCompletenessKind | "missing">;
}

/** Twelve weeks of intake logging ending at `asOfDate`. A day counts as
 * logged when the coaching replay holds an intake total (or a fasting day). */
export function loggingCoverage(
  series: readonly CoachingDailyStateOut[],
  asOfDate: string,
): LoggingCoverage {
  const to = asOfDate;
  const from = formatPlainDate(
    addDays(parsePlainDate(asOfDate), -(COVERAGE_DAYS - 1)),
  );
  const status = new Map<string, DayCompletenessKind | "missing">();
  const days: ActivityDay[] = [];
  let logged = 0;
  let complete = 0;
  for (const day of series) {
    if (day.date < from || day.date > to) continue;
    const hasIntake =
      day.intakeKcal !== null || day.dayCompleteness === "fasting";
    const kind = hasIntake ? day.dayCompleteness : "missing";
    status.set(day.date, kind);
    if (!hasIntake) continue;
    logged++;
    if (kind === "complete" || kind === "fasting") complete++;
    days.push({ date: day.date, count: 1 });
  }
  return { from, to, days, logged, complete, status };
}

export function LoggingCoverageCalendar({
  series,
  asOfDate,
}: {
  series: readonly CoachingDailyStateOut[];
  asOfDate: string;
}) {
  const coverage = useMemo(
    () => loggingCoverage(series, asOfDate),
    [series, asOfDate],
  );
  const describe = (day: ActivityDay) => {
    const kind = coverage.status.get(day.date);
    const label =
      kind && kind !== "missing" ? COMPLETENESS_LABEL[kind] : "not logged";
    return `${formatCalendarDay(day.date, "dateShort")} · ${label}`;
  };
  return (
    <ActivityCalendarCard
      days={coverage.days}
      from={coverage.from}
      to={coverage.to}
      title="Meal logging coverage"
      meta={`Last 12 weeks · ${formatCount(coverage.logged)} of ${formatCount(COVERAGE_DAYS)} days logged · ${formatCount(coverage.complete)} complete`}
      rowsLabel="Logged days"
      describeDay={describe}
      footer="Coverage, not a streak. Shaded days have an intake total; hover a day for complete, partial or uncertain."
    />
  );
}
