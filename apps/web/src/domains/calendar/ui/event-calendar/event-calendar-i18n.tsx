// oxlint-disable-next-line cubby/no-inline-display-format -- the event calendar formats calendar period labels
import { addDays, format, isSameYear } from "date-fns";

import type {
  CalendarPeriod,
  EventCalendarDateRange,
} from "./event-calendar-types";

interface EventCalendarI18nConfig {
  labels: {
    continues: string;
  };
  formats: {
    monthTitle: string;
    monthDayHeader: string;
    monthDayHeaderNarrow: string;
    monthCellAriaLabel: string;
    monthCellDay: string;
  };
  functions: {
    formatTitle: (
      period: CalendarPeriod,
      ctx: {
        date: Date;
        activeRange: EventCalendarDateRange;
      },
    ) => string;
  };
}
const DEFAULT_LABELS: EventCalendarI18nConfig["labels"] = {
  continues: "continues",
};
const DEFAULT_FORMATS: EventCalendarI18nConfig["formats"] = {
  monthTitle: "MMMM yyyy",
  monthDayHeader: "EEE",
  monthDayHeaderNarrow: "EEEEE",
  monthCellAriaLabel: "PPPP",
  monthCellDay: "d",
};
function functions(
  formats: EventCalendarI18nConfig["formats"],
): EventCalendarI18nConfig["functions"] {
  return {
    formatTitle: (view, { date, activeRange }) => {
      // Multi-week rolling spans straddle months as often as not, so their
      // label names the range; week and month title by the anchor month.
      if (view !== "fortnight" && view !== "4-weeks")
        return format(date, formats.monthTitle);
      const last = addDays(activeRange.end, -1);
      // A span across New Year names both years, as the period title does.
      const startPattern = isSameYear(activeRange.start, last)
        ? "MMM d"
        : "MMM d, yyyy";
      return `${format(activeRange.start, startPattern)} \u2013 ${format(last, "MMM d, yyyy")}`;
    },
  };
}
const DEFAULT_EVENT_CALENDAR_I18N: EventCalendarI18nConfig = {
  labels: DEFAULT_LABELS,
  formats: DEFAULT_FORMATS,
  functions: functions(DEFAULT_FORMATS),
};
export { DEFAULT_EVENT_CALENDAR_I18N };
