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
}

const monthIndex = (month: string) => {
  const [year = 0, value = 1] = month.split("-").map(Number);
  return year * 12 + value - 1;
};
const monthOf = (index: number) =>
  `${Math.floor(index / 12)}-${String((index % 12) + 1).padStart(2, "0")}`;
const nameOf = (index: number) => MONTH_NAMES[index % 12] ?? "";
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
    });
  if (lastSpend !== undefined && monthOf(lastSpend) >= last.end)
    buckets.push({
      key: "after",
      label: "After",
      start: last.end,
      end: monthOf(lastSpend + 1),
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

/** Signed likely hired-out difference for one trade; null when unpriced. */
export const comparedDifference = (
  row: ProjectReportTrade,
  comparison: NonNullable<ProjectReportOut["comparison"]>,
): number | null => {
  const compared = comparedRange(row, comparison);
  return compared ? compared.likely - row.net : null;
};

/** Spend left out of the comparison, or null when under the $1 display threshold. */
export const uncoveredSpend = (
  report: Pick<ProjectReportOut, "net">,
  comparison: NonNullable<ProjectReportOut["comparison"]>,
): number | null => {
  const unpriced = report.net - comparison.paid;
  return Math.abs(unpriced) >= 1 ? unpriced : null;
};

/** One trade on the paid against hired-out chart, or every trade left over. */
export interface HireOutRow {
  key: string;
  label: string;
  paid: number;
  hired: number;
}

const HIRE_OUT_TRADES = 6;

/**
 * The trades whose hired-out price is furthest from what was paid, largest
 * difference first. "Everything else" is the remainder, so the rows always
 * add up to the compared totals.
 */
export function hireOutRows(
  report: Pick<ProjectReportOut, "trades" | "comparison">,
): HireOutRow[] {
  const { comparison, trades } = report;
  if (!comparison) return [];
  const rows = trades
    .flatMap((row) =>
      row.handsOff
        ? [
            {
              key: row.trade ?? "none",
              label: row.label,
              paid: row.net,
              hired: row.handsOff.likely,
            },
          ]
        : [],
    )
    .filter(({ paid, hired }) => Math.abs(hired - paid) >= 0.5)
    .sort((a, b) => Math.abs(b.hired - b.paid) - Math.abs(a.hired - a.paid))
    .slice(0, HIRE_OUT_TRADES);
  const rest = {
    key: "rest",
    label: "Everything else",
    paid: comparison.paid - rows.reduce((sum, { paid }) => sum + paid, 0),
    hired:
      comparison.direct.likely -
      rows.reduce((sum, { hired }) => sum + hired, 0),
  };
  return Math.abs(rest.paid) >= 0.5 || Math.abs(rest.hired) >= 0.5
    ? [...rows, rest]
    : rows;
}

/**
 * The average markup of high-end design-build remodelers, from the Journal of
 * Light Construction's 2016 comparison of the two business models.
 */
const DESIGN_BUILD_MARKUP = 55;

/** The same work from a high-end design-build firm, which marks up more. */
export function designBuildPrice(
  report: Pick<ProjectReportOut, "comparison" | "estimate">,
) {
  const { comparison, estimate } = report;
  if (
    !comparison ||
    !estimate ||
    estimate.content.gcMarkup.likely >= DESIGN_BUILD_MARKUP
  )
    return null;
  return (
    comparison.lines.likely * (1 + DESIGN_BUILD_MARKUP / 100) +
    comparison.passThrough
  );
}

/**
 * The contractor price without design, drawings and permits, for someone who
 * brings their own. Their markup comes off too, and so does what the household
 * paid for the same work. Null when the estimate prices no planning.
 */
export function withoutPlanning(
  report: Pick<ProjectReportOut, "trades" | "comparison" | "estimate">,
) {
  const { comparison } = report;
  const planning = report.trades.find(({ trade }) => trade === "planning");
  const markup = report.estimate?.content.gcMarkup;
  if (!comparison || !markup || !planning?.handsOff) return null;
  const { withGc } = comparison;
  const { handsOff } = planning;
  const less = (bound: "low" | "likely" | "high") =>
    withGc[bound] - handsOff[bound] * (1 + markup[bound] / 100);
  return {
    price: { low: less("low"), likely: less("likely"), high: less("high") },
    planningPaid: planning.net,
    paid: comparison.paid - planning.net,
  };
}
