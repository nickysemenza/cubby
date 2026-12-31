import vectors from "@cubby/schemas/golden-vectors/calendar-range-totals.json";
import { expect, it } from "vite-plus/test";

import { calendarRangeSummary } from "./calendar-range-bar";

it.each(vectors.cases)("$name", ({ start, end, days, today, summary }) => {
  const summaries = Object.fromEntries(
    days.map(({ day, ...totals }) => [day, totals]),
  );
  expect(calendarRangeSummary({ start, end }, summaries, today)).toBe(summary);
});
