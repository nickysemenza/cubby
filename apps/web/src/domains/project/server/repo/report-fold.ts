import type {
  ProjectReportCell,
  ProjectReportCostSplit,
  ProjectReportEstimate,
  ProjectReportOut,
  ProjectReportOutline,
  ProjectReportPhase,
  ProjectReportPhaseSpend,
  ProjectReportRange,
  ProjectReportTrade,
} from "@cubby/schemas/project-report";
import { TRADE_LABELS, type Trade } from "@cubby/schemas/task-fields";
import { cents, dollars } from "@cubby/schemas/values/money";
import { groupBy, partition, sumBy } from "es-toolkit";

/**
 * The project report's arithmetic. Every figure folds from one list of ledger
 * cells in whole cents, so trades, months, phases and the residuals each sum
 * to the same net. Planned lines count only toward `committed`.
 */

type CentRange = { low: number; likely: number; high: number };
const NO_RANGE: CentRange = { low: 0, likely: 0, high: 0 };

const mapRange = (
  range: CentRange,
  map: (value: number) => number,
): CentRange => ({
  low: map(range.low),
  likely: map(range.likely),
  high: map(range.high),
});
const addRange = (a: CentRange, b: CentRange): CentRange => ({
  low: a.low + b.low,
  likely: a.likely + b.likely,
  high: a.high + b.high,
});
const dollarRange = (range: CentRange): ProjectReportRange =>
  mapRange(range, dollars);

const tradeLabel = (trade: Trade | null) =>
  trade === null ? "No trade" : TRADE_LABELS[trade];

const add = <K>(totals: Map<K, number>, key: K, value: number) =>
  totals.set(key, (totals.get(key) ?? 0) + value);

/** Every "yyyy-MM" from `first` to `last`, gaps included. */
export function monthSpan(first: string, last: string): string[] {
  const months: string[] = [];
  let [year = 0, month = 1] = first.split("-").map(Number);
  for (;;) {
    const value = `${year}-${String(month).padStart(2, "0")}`;
    if (value > last) return months;
    months.push(value);
    month += 1;
    if (month > 12) {
      month = 1;
      year += 1;
    }
  }
}

const dayOf = (value: string) => Date.parse(`${value}T00:00:00Z`) / 86_400_000;

/**
 * The phase a cell belongs to: the one that claims the expense by id, else
 * among phases listing its trade, the one whose window holds its date, else
 * the nearest. Overlapping windows and equal
 * distances go to the phase that starts first. Undated spend is placed only
 * when a single phase lists the trade.
 */
export function phaseOfCell(
  phases: readonly ProjectReportPhase[],
  cell: Pick<ProjectReportCell, "expenseId" | "trade" | "date">,
): string | null {
  const { expenseId, trade, date } = cell;
  const claimed = phases.find((phase) => phase.expenseIds.includes(expenseId));
  if (claimed) return claimed.key;
  if (trade === null) return null;
  const candidates = phases.filter((phase) => phase.trades.includes(trade));
  const [only] = candidates;
  if (!only) return null;
  if (candidates.length === 1) return only.key;
  if (date === null) return null;
  const day = dayOf(date);
  const distance = (phase: ProjectReportPhase) =>
    Math.max(dayOf(phase.startDate) - day, day - dayOf(phase.endDate), 0);
  return [...candidates].sort(
    (a, b) =>
      distance(a) - distance(b) || a.startDate.localeCompare(b.startDate),
  )[0]!.key;
}

function sumLines<K>(
  estimate: ProjectReportEstimate | null,
  keyOf: (line: ProjectReportEstimate["lines"][number]) => K,
): Map<K, CentRange> {
  const totals = new Map<K, CentRange>();
  for (const line of estimate?.lines ?? []) {
    const key = keyOf(line);
    totals.set(
      key,
      addRange(totals.get(key) ?? NO_RANGE, mapRange(line, cents)),
    );
  }
  return totals;
}

function costSplit(
  cells: readonly ProjectReportCell[],
): ProjectReportCostSplit {
  const of = (rows: readonly ProjectReportCell[]) =>
    dollars(sumBy(rows, (row) => cents(row.net)));
  const byType = groupBy(cells, (row) => row.costType ?? "none");
  return {
    materials: of(byType["materials"] ?? []),
    services: of(byType["services"] ?? []),
    tools: of(byType["tools"] ?? []),
    net: of(cells),
  };
}

const vendorSplits = (cells: readonly ProjectReportCell[]) =>
  Object.values(groupBy(cells, (row) => row.vendorId ?? "none"))
    .map((rows) => ({
      id: rows[0]!.vendorId,
      name: rows[0]!.vendorName,
      ...costSplit(rows),
    }))
    .filter(
      (row) =>
        row.net !== 0 ||
        row.materials !== 0 ||
        row.services !== 0 ||
        row.tools !== 0,
    )
    .sort((a, b) => b.net - a.net);

/** Appliances and furniture cost the same whoever does the work; tools do not. */
const isPassThrough = (cell: ProjectReportCell) =>
  cell.trade === "appliances" && cell.costType !== "tools";

function phaseHandsOff(
  key: string,
  cells: readonly ProjectReportCell[],
  estimate: ProjectReportEstimate | null,
): Pick<ProjectReportPhaseSpend, "handsOff" | "handsOffMaterials"> {
  const lines = estimate?.lines.filter((line) => line.phaseKey === key) ?? [];
  const passThrough = estimate
    ? sumBy(cells.filter(isPassThrough), (row) => cents(row.net))
    : 0;
  if (lines.length === 0 && passThrough === 0)
    return { handsOff: null, handsOffMaterials: null };
  const total = lines.reduce(
    (sum, line) => addRange(sum, mapRange(line, cents)),
    mapRange(NO_RANGE, () => passThrough),
  );
  return {
    handsOff: dollarRange(total),
    handsOffMaterials: lines.some((line) => line.materials === null)
      ? null
      : dollars(passThrough + sumBy(lines, (line) => cents(line.materials!))),
  };
}

function tradeRows(
  cells: readonly ProjectReportCell[],
  months: readonly string[],
  estimate: ProjectReportEstimate | null,
): ProjectReportTrade[] {
  const byTrade = new Map<Trade | null, ProjectReportCell[]>();
  for (const cell of cells) {
    const rows = byTrade.get(cell.trade);
    if (rows) rows.push(cell);
    else byTrade.set(cell.trade, [cell]);
  }
  const handsOff = sumLines(estimate, (line) => line.trade);
  // A trade done with no recorded spend still has a contractor price.
  for (const trade of handsOff.keys())
    if (!byTrade.has(trade)) byTrade.set(trade, []);
  const monthAt = new Map(months.map((month, index) => [month, index]));
  return [...byTrade]
    .map(([trade, rows]) => {
      const costTypes = new Map<string, number>();
      const vendors = new Map<string, { name: string; net: number }>();
      const byMonth = months.map(() => 0);
      let undated = 0;
      let net = 0;
      for (const row of rows) {
        const value = cents(row.net);
        net += value;
        add(costTypes, row.costType, value);
        const at = row.date ? monthAt.get(row.date.slice(0, 7)) : undefined;
        if (at === undefined) undated += value;
        else byMonth[at] = (byMonth[at] ?? 0) + value;
        if (row.vendorId && row.vendorName) {
          const vendor = vendors.get(row.vendorId);
          if (vendor) vendor.net += value;
          else vendors.set(row.vendorId, { name: row.vendorName, net: value });
        }
      }
      const [top] = [...vendors].sort(([, a], [, b]) => b.net - a.net);
      const estimated = handsOff.get(trade as Trade);
      return {
        trade,
        label: tradeLabel(trade),
        materials: dollars(costTypes.get("materials") ?? 0),
        services: dollars(costTypes.get("services") ?? 0),
        tools: dollars(costTypes.get("tools") ?? 0),
        net: dollars(net),
        byMonth: byMonth.map(dollars),
        undated: dollars(undated),
        topVendor:
          top && top[1].net > 0
            ? {
                id: top[0] as NonNullable<ProjectReportCell["vendorId"]>,
                name: top[1].name,
                net: dollars(top[1].net),
              }
            : null,
        handsOff: estimated ? dollarRange(estimated) : null,
      };
    })
    .sort((a, b) => b.net - a.net);
}

/**
 * Both sides price the same scope: trades the estimate covers, plus appliances
 * at their real cost. A trade paid for but not priced is listed, not counted.
 */
function comparison(
  cells: readonly ProjectReportCell[],
  estimate: ProjectReportEstimate,
): ProjectReportOut["comparison"] {
  const priced = new Set<Trade>(estimate.lines.map((line) => line.trade));
  const uncovered = new Map<string, number>();
  let passThrough = 0;
  let tools = 0;
  let paid = 0;
  for (const cell of cells) {
    const value = cents(cell.net);
    const appliance = cell.trade === "appliances";
    if (!appliance && !(cell.trade && priced.has(cell.trade))) {
      add(uncovered, tradeLabel(cell.trade), value);
      continue;
    }
    paid += value;
    if (cell.costType === "tools") tools += value;
    else if (isPassThrough(cell)) passThrough += value;
  }
  const lines = sumLines(estimate, () => "all").get("all") ?? NO_RANGE;
  const markup: CentRange = {
    low: Math.round((lines.low * estimate.gcMarkup.low) / 100),
    likely: Math.round((lines.likely * estimate.gcMarkup.likely) / 100),
    high: Math.round((lines.high * estimate.gcMarkup.high) / 100),
  };
  const direct = mapRange(lines, (value) => value + passThrough);
  return {
    lines: dollarRange(lines),
    passThrough: dollars(passThrough),
    tools: dollars(tools),
    paid: dollars(paid),
    direct: dollarRange(direct),
    gcMarkup: dollarRange(markup),
    withGc: dollarRange(addRange(direct, markup)),
    savedAfterTools: dollarRange(mapRange(direct, (value) => value - paid)),
    savedBeforeTools: dollarRange(
      mapRange(direct, (value) => value - (paid - tools)),
    ),
    uncovered: [...uncovered]
      .filter(([, value]) => value !== 0)
      .sort(([, x], [, y]) => y - x)
      .map(([label, value]) => ({ label, net: dollars(value) })),
  };
}

export function foldProjectReport(
  allCells: readonly ProjectReportCell[],
  outline: ProjectReportOutline | null,
  estimate: ProjectReportEstimate | null,
): Omit<ProjectReportOut, "projectId" | "outline" | "estimate" | "unreadable"> {
  const [plannedCells, cells] = partition(allCells, (cell) => cell.planned);
  const dates = cells.flatMap((cell) => (cell.date ? [cell.date] : [])).sort();
  const months = dates.length
    ? monthSpan(dates[0]!.slice(0, 7), dates.at(-1)!.slice(0, 7))
    : [];
  const byMonth = new Map<string, number>();
  const byPhase = new Map<string | null, ProjectReportCell[]>();
  const outsideDates = new Map<string, number>();
  let net = 0;
  let undated = 0;
  for (const cell of cells) {
    const value = cents(cell.net);
    net += value;
    if (cell.date) add(byMonth, cell.date.slice(0, 7), value);
    else undated += value;
    if (!outline) continue;
    const key = phaseOfCell(outline.phases, cell);
    byPhase.set(key, [...(byPhase.get(key) ?? []), cell]);
    const phase = outline.phases.find((row) => row.key === key);
    if (
      phase &&
      (!cell.date || cell.date < phase.startDate || cell.date > phase.endDate)
    )
      add(outsideDates, phase.key, value);
  }
  const known = new Set(outline?.phases.map((phase) => phase.key));
  const unphasedHandsOff = sumLines(estimate, ({ phaseKey }) =>
    phaseKey !== null && known.has(phaseKey) ? phaseKey : null,
  ).get(null);
  return {
    net: dollars(net),
    committed: dollars(sumBy(plannedCells, (cell) => cents(cell.net))),
    months,
    monthly: months.map((month) => dollars(byMonth.get(month) ?? 0)),
    undated: dollars(undated),
    trades: tradeRows(cells, months, estimate),
    phases: (outline?.phases ?? []).map(({ key }) => {
      const claimed = byPhase.get(key) ?? [];
      return {
        key,
        ...costSplit(claimed),
        vendors: vendorSplits(claimed),
        outsideDates: dollars(outsideDates.get(key) ?? 0),
        ...phaseHandsOff(key, claimed, estimate),
      };
    }),
    unphased: costSplit(byPhase.get(null) ?? []).net,
    unphasedHandsOff: unphasedHandsOff ? dollarRange(unphasedHandsOff) : null,
    comparison: estimate ? comparison(cells, estimate) : null,
  };
}
