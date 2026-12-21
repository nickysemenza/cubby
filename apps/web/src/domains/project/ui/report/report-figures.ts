import type {
  ProjectReportOut,
  ProjectReportTrade,
} from "@cubby/schemas/project-report";

/** Beyond this many columns a month grid stops being readable. */
const MONTH_COLUMNS = 14;
const MONTH_NAMES = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
];

/** One column of the report's shared time axis. `end` is exclusive. */
export interface ReportBucket {
  key: string;
  label: string;
  start: string;
  end: string;
  /** Spend outside the phases, folded into one column at either edge. */
  edge?: "before" | "after";
}

const monthIndex = (month: string) => {
  const [year = 0, value = 1] = month.split("-").map(Number);
  return year * 12 + value - 1;
};
const monthOf = (index: number) =>
  `${Math.floor(index / 12)}-${String((index % 12) + 1).padStart(2, "0")}`;
const nameOf = (index: number) => MONTH_NAMES[index % 12] ?? "";
/** `2024-05` as `May 2024`. */
export const monthLabel = (month: string) =>
  `${nameOf(monthIndex(month))} ${month.slice(0, 4)}`;
const shortYear = (index: number) =>
  `’${String(Math.floor(index / 12)).slice(-2)}`;

/**
 * The time axis every report chart shares: months, or quarters or years when
 * the project ran long. Given the phases' own window, spend before and after
 * it folds into one edge column each, so a deposit paid a year early does not
 * squeeze the work itself.
 */
export function reportBuckets(
  months: readonly string[],
  window: { start: string; end: string } | null,
): ReportBucket[] {
  const spend = months.map(monthIndex);
  const from = window ? monthIndex(window.start) : spend[0];
  const to = window ? monthIndex(window.end) : spend.at(-1);
  if (from === undefined || to === undefined || to < from) return [];
  const count = to - from + 1;
  const size = count <= MONTH_COLUMNS ? 1 : count <= MONTH_COLUMNS * 3 ? 3 : 12;
  const buckets: ReportBucket[] = [];
  const manyYears = Math.floor(from / 12) !== Math.floor(to / 12);
  for (let at = from - (from % size); at <= to; at += size)
    buckets.push({
      key: monthOf(at),
      label:
        size === 12
          ? String(Math.floor(at / 12))
          : size === 3
            ? `Q${Math.floor((at % 12) / 3) + 1} ${shortYear(at)}`
            : manyYears && (at === from || at % 12 === 0)
              ? `${nameOf(at)} ${shortYear(at)}`
              : nameOf(at),
      start: monthOf(at),
      end: monthOf(at + size),
    });
  const first = buckets[0]!;
  const last = buckets.at(-1)!;
  const [firstSpend] = spend;
  const lastSpend = spend.at(-1);
  if (firstSpend !== undefined && monthOf(firstSpend) < first.start)
    buckets.unshift({
      key: "before",
      label: "Before",
      start: monthOf(firstSpend),
      end: first.start,
      edge: "before",
    });
  if (lastSpend !== undefined && monthOf(lastSpend) >= last.end)
    buckets.push({
      key: "after",
      label: "After",
      start: last.end,
      end: monthOf(lastSpend + 1),
      edge: "after",
    });
  return buckets;
}

/** Sum a month-aligned series into the buckets. */
export const bucketSums = (
  buckets: readonly ReportBucket[],
  months: readonly string[],
  values: readonly number[],
): number[] =>
  buckets.map(({ start, end }) =>
    months.reduce(
      (sum, month, index) =>
        month >= start && month < end ? sum + (values[index] ?? 0) : sum,
      0,
    ),
  );

const dayNumber = (value: string) =>
  Date.parse(`${value}T00:00:00Z`) / 86_400_000;

/** Where a day falls on the axis, 0 to 100. Every column is equally wide. */
export function axisPosition(
  buckets: readonly ReportBucket[],
  day: string,
): number {
  const [first] = buckets;
  if (!first || day.slice(0, 7) < first.start) return 0;
  const at = buckets.findIndex(({ end }) => day.slice(0, 7) < end);
  const bucket = buckets[at];
  if (!bucket) return 100;
  const start = dayNumber(`${bucket.start}-01`);
  const end = dayNumber(`${bucket.end}-01`);
  return (
    ((at + (dayNumber(day) - start) / (end - start)) / buckets.length) * 100
  );
}

/**
 * What one trade costs hands-off in the comparison. Appliances cost the same
 * whoever does the work; null means nobody priced the trade.
 */
export const comparedRange = (
  row: ProjectReportTrade,
  comparison: NonNullable<ProjectReportOut["comparison"]>,
) => {
  const { passThrough } = comparison;
  if (row.trade === "appliances")
    return { low: passThrough, likely: passThrough, high: passThrough };
  return row.handsOff;
};

export interface BridgeStep {
  key: string;
  label: string;
  from: number;
  to: number;
  kind: "paid" | "gap" | "estimate";
}

const BRIDGE_TRADES = 5;

/**
 * From what was paid to what hiring it out would have cost: the largest
 * trade gaps, the rest as one step, then general contractor markup. The rest
 * is the remainder, so the steps always end on the compared totals.
 */
export function bridgeSteps(
  report: Pick<ProjectReportOut, "trades" | "comparison">,
): BridgeStep[] {
  const { comparison, trades } = report;
  if (!comparison) return [];
  const gaps = trades
    .flatMap((row) =>
      row.handsOff
        ? [
            {
              key: row.trade ?? "none",
              label: row.label,
              gap: row.handsOff.likely - row.net,
            },
          ]
        : [],
    )
    .sort((a, b) => Math.abs(b.gap) - Math.abs(a.gap))
    .slice(0, BRIDGE_TRADES);
  let running = comparison.paid;
  const steps: BridgeStep[] = [
    { key: "paid", label: "You paid", from: 0, to: running, kind: "paid" },
  ];
  for (const { key, label, gap } of gaps) {
    steps.push({ key, label, from: running, to: running + gap, kind: "gap" });
    running += gap;
  }
  const direct = comparison.direct.likely;
  if (Math.abs(direct - running) >= 0.5)
    steps.push({
      key: "rest",
      label: "Everything else",
      from: running,
      to: direct,
      kind: "gap",
    });
  const withGc = comparison.withGc.likely;
  return [
    ...steps,
    {
      key: "direct",
      label: "Hiring each trade",
      from: 0,
      to: direct,
      kind: "estimate",
    },
    {
      key: "markup",
      label: "General contractor",
      from: direct,
      to: withGc,
      kind: "gap",
    },
    {
      key: "with-gc",
      label: "With a contractor",
      from: 0,
      to: withGc,
      kind: "estimate",
    },
  ];
}
