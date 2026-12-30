import { formatCalendarDay } from "~/lib/date-format";

export function monthLabel(
  key: string,
  format: "compact" | "full" = "compact",
): string {
  const [year, month] = key.split("-");
  return formatCalendarDay(
    new Date(Number(year), Number(month) - 1, 1),
    format === "full" ? "monthYear" : "monthYearCompact",
  );
}
