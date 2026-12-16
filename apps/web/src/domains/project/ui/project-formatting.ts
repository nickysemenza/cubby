import { formatCalendarDay } from "~/lib/date-format";

export function monthLabel(key: string): string {
  const [year, month] = key.split("-");
  return formatCalendarDay(
    new Date(Number(year), Number(month) - 1, 1),
    "monthYearCompact",
  );
}
