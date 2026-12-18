import type { ExpenseMonthlySummaryOut } from "@cubby/schemas/project";

import type { HomeAsOfWindow } from "./home-as-of-window";

/** A missing prior month is not a zero-dollar month. Compare only the months
 * with recorded activity and carry each shorter month's final total forward. */
export function spendPace(
  rows: ExpenseMonthlySummaryOut,
  window: HomeAsOfWindow["spend"],
) {
  const today = window.filters.dateTo;
  const month = today.slice(0, 7);
  const periods = Array.from(
    { length: Number(today.slice(-2)) },
    (_, i) => month + "-" + String(i + 1).padStart(2, "0"),
  );
  const current = rows.find((row) => row.month === month);
  const prior = rows.filter(
    (row) =>
      row.month < month && row.count > 0 && window.months.includes(row.month),
  );
  const daily = (row: ExpenseMonthlySummaryOut[number] | undefined) => {
    const cents = new Map(
      row?.daily?.map((day) => [day.date.slice(-2), Math.round(day.net * 100)]),
    );
    let sum = 0;
    return periods.map((date) => (sum += cents.get(date.slice(-2)) ?? 0));
  };
  const history = prior.map(daily);
  const reference = history.length
    ? periods.map(
        (_, i) =>
          history.reduce((sum, values) => sum + (values[i] ?? 0), 0) /
          history.length /
          100,
      )
    : null;
  const expected = reference?.at(-1) ?? null;
  const net = current?.net ?? 0;
  return {
    periods,
    values: daily(current).map((cents) => cents / 100),
    reference,
    priorMonths: prior.length,
    expected,
    net,
    settled: (current?.actual ?? 0) - (current?.credits ?? 0),
    committed: current?.committed ?? 0,
    delta:
      expected != null && expected > 0 ? (net - expected) / expected : null,
    count: current?.count ?? 0,
  };
}
