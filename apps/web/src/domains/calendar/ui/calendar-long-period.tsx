import {
  CALENDAR_OVERVIEW_SPEND_FLOOR,
  calendarItemKey,
  calendarItemLateDays,
  calendarOverviewDrawsShipments,
  type CalendarOverviewDay,
  type CalendarOverviewItem,
  type CalendarPlantingSeason,
  sumCalendarDays,
} from "@cubby/schemas/calendar";
import {
  civilOfEpochDay,
  type EpochDay,
  epochDayOf,
  plainDateOfEpochDay,
} from "@cubby/schemas/values/calendar-layout/days";
import {
  fitRows,
  type LayoutSpan,
  type Placement,
  placeWeeks,
  placeMonths,
  placeContinuous,
  type RowChip,
  type RowRun,
  segment,
  type SpanRun,
  stackIntervals,
  stackRow,
} from "@cubby/schemas/values/calendar-layout/layout";
import { countLabel } from "@cubby/schemas/values/pluralize";
import { cn } from "cn";
import {
  type CSSProperties,
  memo,
  type ReactNode,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";

import { formatCalendarDay } from "~/lib/date-format";
import { formatCompactCurrency, formatCurrency } from "~/lib/number-format";
import { Picker } from "~/ui/forms/picker";
import type { Icon } from "~/ui/icon";
import { InProgressIcon } from "~/ui/icons/in-progress.gen";
import { IncompleteIcon } from "~/ui/icons/incomplete.gen";
import { ShipmentIcon } from "~/ui/icons/shipment.gen";
import { SuccessIcon } from "~/ui/icons/success.gen";
import { WarningIcon } from "~/ui/icons/warning.gen";

import {
  type CalendarDayRange,
  CalendarDayInteractionProvider,
  useCalendarDayCell,
} from "./calendar-day-interaction";
import { calendarEventClass } from "./calendar-event-style";
import {
  CALENDAR_HEAT,
  CALENDAR_SHADE_OPTIONS,
  type CalendarHeatShade,
  type CalendarShade,
  calendarHeatLegend,
  calendarHeatReading,
  heatFill,
  heatHatch,
} from "./calendar-heat";
import {
  continuousColumns,
  DAY_HEADER_GAP_PX,
  DAY_HEADER_PADDING_PX,
  DAY_MARK_PX,
  fitDayHeader,
  overviewChipPriority,
  overviewEventLabel,
  overviewEventStyle,
  overviewEventTitle,
  overviewItemColor,
  overviewSpendOf,
} from "./calendar-overview-model";
import { CalendarRangeBar } from "./calendar-range-bar";
import type { CalendarYearLayout } from "./calendar-search";

/* oxlint-disable jsx-a11y/prefer-tag-over-role -- A CSS-grid ARIA grid, as the month grid is: rows are flex, records overlay their row, and a table cannot lay either out. */

export type CalendarLongPeriodKind = "quarter" | "half-year" | "year";

/** One rhythm of about fourteen rows: a week, a fortnight or four weeks to a row. */
const WEEKS_PER_ROW = {
  quarter: 1,
  "half-year": 2,
  year: 4,
} satisfies Record<CalendarLongPeriodKind, number>;
/**
 * Routine recorded spend under these amounts stays in the Spend shade and the
 * day's list rather than taking a line of the grid. The overview read applies
 * the same floors, so what it leaves out is what the grid would skip.
 */
const SPEND_FLOOR = CALENDAR_OVERVIEW_SPEND_FLOOR;
/** Lanes a row gives its planting seasons before they merge into one bar. */
const SEASON_LANES = {
  quarter: 2,
  "half-year": 2,
  year: 1,
} satisfies Record<CalendarLongPeriodKind, number>;

const HEADER_PX = 24;
const DAY_HEADER_PX = 18;
const LANE_PX = 16;
const ROW_FIXED_PX = DAY_HEADER_PX + 4;
const GUTTER_PX = 76;
/** The grid never squeezes below this, whatever the viewport. */
const MIN_HEIGHT_PX = 420;
const BOTTOM_GAP_PX = 16;
/** A label spills into at most this much free space past its own day. */
const LABEL_REACH_PX = 200;
const UNBOUNDED = 64;
const HEAT_RUN_LANES = 2;
const WEEKDAYS = [
  "Sunday",
  "Monday",
  "Tuesday",
  "Wednesday",
  "Thursday",
  "Friday",
  "Saturday",
] as const;

/** The grid's text, as the canvas measures it. */
type TextStyle = "sans" | "mono" | "bold";

let measureContext: CanvasRenderingContext2D | null | undefined;
const fonts: Partial<Record<TextStyle, string>> = {};
const measured = new Map<string, number>();

/** The computed family of a class, read once from a hidden probe. */
function probeFamily(className: string): string {
  const probe = document.createElement("span");
  probe.className = className;
  probe.style.position = "absolute";
  probe.style.visibility = "hidden";
  document.body.append(probe);
  const family = getComputedStyle(probe).fontFamily;
  probe.remove();
  return family;
}

/**
 * A label's width at the grid's 11px text in its real font, sans, mono
 * figures or the bold month name. Without a canvas (SSR) it estimates
 * generously, so a figure is never promised room it lacks.
 */
function textWidth(text: string, style: TextStyle = "sans"): number {
  if (!text) return 0;
  const cacheKey = `${style}\u0000${text}`;
  const known = measured.get(cacheKey);
  if (known !== undefined) return known;
  if (measureContext === undefined)
    measureContext =
      typeof document === "undefined"
        ? null
        : document.createElement("canvas").getContext("2d");
  if (!measureContext)
    return text.length * (style === "mono" ? 7 : style === "bold" ? 7 : 6.5);
  const font = (fonts[style] ??=
    style === "mono"
      ? `600 11px ${probeFamily("font-mono")}`
      : style === "bold"
        ? `700 11px ${getComputedStyle(document.body).fontFamily}`
        : `500 11px ${getComputedStyle(document.body).fontFamily}`);
  measureContext.font = font;
  const width = Math.ceil(measureContext.measureText(text).width);
  measured.set(cacheKey, width);
  return width;
}

const spansDays = (
  item: Pick<CalendarOverviewItem, "startDate" | "endDateExclusive">,
) => epochDayOf(item.endDateExclusive) - epochDayOf(item.startDate) > 1;

const spendOf = overviewSpendOf;

type ChipDraw = {
  key: string;
  item: CalendarOverviewItem;
  day: string;
  /** Lower ink for what is finished; urgency for what is late. */
  tone: "default" | "muted" | "late";
  mark: Icon | null;
  color: string;
  amount: string | null;
  amountTone: "default" | "warning" | "positive";
  suffix: string | null;
  label: string;
};

type RunDraw =
  | {
      type: "item";
      item: CalendarOverviewItem;
      color: string;
      dashed: boolean;
      planned: boolean;
    }
  | {
      type: "season";
      season: CalendarPlantingSeason;
      marks: { day: EpochDay; milestone: string }[];
    }
  | { type: "seasons"; count: number; hairline: boolean };

type PlacedRun = {
  key: string;
  from: number;
  to: number;
  lane: number;
  firstDay: EpochDay;
  clippedStart: boolean;
  clippedEnd: boolean;
  draw: RunDraw;
};

type PlacedChip = {
  col: number;
  span: number;
  lane: number;
  draw: ChipDraw;
};

type MonthTotal = {
  label: string;
  name: string;
  figure: string;
  planned: string | null;
  spoken: string;
};

type RowLayout = {
  index: number;
  height: number;
  cells: Placement["cells"];
  runs: PlacedRun[];
  chips: PlacedChip[];
  /** Records the row had no lane for, per column. */
  overflow: number[];
  /** Columns whose hidden records include something overdue. */
  overflowLate: boolean[];
  months: MonthTotal[];
};

/** How one single-day record reads as a line in the grid. */
function chipDraw(
  item: CalendarOverviewItem,
  day: string,
  today: string,
  rolled: boolean,
): ChipDraw {
  const color = overviewItemColor(item, today);
  const late = calendarItemLateDays(item, today);
  const amountValue = spendOf(item);
  const planned = item.kind === "expense" && item.future;
  const done = item.kind === "task" && item.status === "done";
  const mark: Icon | null =
    late !== null
      ? WarningIcon
      : item.kind === "task"
        ? done
          ? SuccessIcon
          : item.status === "in_progress"
            ? InProgressIcon
            : IncompleteIcon
        : item.kind === "shipment"
          ? ShipmentIcon
          : null;
  const amount =
    item.kind === "expense" || item.kind === "purchase"
      ? amountValue < 0
        ? `−${formatCurrency(-amountValue)}`
        : formatCurrency(planned ? (item.cost ?? 0) : amountValue)
      : null;
  const suffix = rolled && late !== null ? `${late}d late` : null;
  return {
    key: calendarItemKey(item),
    item,
    day,
    tone: late !== null ? "late" : done ? "muted" : "default",
    mark,
    color,
    amount,
    amountTone: amountValue < 0 ? "positive" : planned ? "warning" : "default",
    suffix,
    label: [
      item.kind === "event" ? overviewEventLabel(item) : item.title,
      planned ? "planned" : null,
      late !== null ? countLabel(late, "day") + " late" : null,
      amount,
    ]
      .filter(Boolean)
      .join(", "),
  };
}

const chipTitle = (item: CalendarOverviewItem) =>
  item.kind === "event" ? overviewEventTitle(item) : item.title;

/** A chip's mark and its padding, before any text. */
const CHIP_CHROME_PX = 14;

const chipWidth = (draw: ChipDraw) =>
  CHIP_CHROME_PX +
  (draw.amount ? textWidth(draw.amount, "mono") + 4 : 0) +
  textWidth(chipTitle(draw.item)) +
  (draw.suffix ? textWidth(draw.suffix, "mono") + 6 : 0) +
  6;

type LayoutInput = {
  period: CalendarLongPeriodKind;
  yearLayout?: CalendarYearLayout;
  start: string;
  end: string;
  items: readonly CalendarOverviewItem[];
  summaries: Readonly<Record<string, CalendarOverviewDay>>;
  plantingSeasons: readonly CalendarPlantingSeason[];
  rolled: { date: string; keys: ReadonlySet<string> };
  today: string;
  shade: CalendarShade;
  width: number;
  height: number;
};

/**
 * Places the period on the shared layout engine: weeks-aligned cells, spans
 * broken into one run per row, records stacked into lanes with their labels
 * spilling into free days, and row heights fitted to the screen.
 */
function longPeriodLayout({
  period,
  yearLayout,
  start,
  end,
  items,
  summaries,
  plantingSeasons,
  rolled,
  today,
  shade,
  width,
  height,
}: LayoutInput): { placement: Placement; rows: RowLayout[] } {
  const range = { start: epochDayOf(start), end: epochDayOf(end) };
  const placement =
    period === "year" && yearLayout === "months"
      ? placeMonths(range)
      : period === "year" && yearLayout === "continuous"
        ? placeContinuous(range, continuousColumns(width, GUTTER_PX))
        : placeWeeks(range, WEEKS_PER_ROW[period]);
  const { cols } = placement;
  const cellWidth = Math.max(1, (width - GUTTER_PX) / cols);
  const heat = shade !== "events";

  // Spans: projects always, and anything else that covers more than a day.
  const drawsShipments = calendarOverviewDrawsShipments(period);
  const spanItems = items.filter((item) => {
    if (rolled.keys.has(calendarItemKey(item))) return false;
    if (item.kind === "project") return true;
    if (heat || item.kind === "planting") return false;
    if (item.kind === "shipment" && !drawsShipments) return false;
    return spansDays(item);
  });
  const spanKeys = new Set(spanItems.map(calendarItemKey));
  const seasons = heat ? [] : plantingSeasons;
  const itemSpans: LayoutSpan[] = spanItems.map((item) => ({
    id: calendarItemKey(item),
    start: epochDayOf(item.startDate),
    end: epochDayOf(item.endDateExclusive),
  }));
  const seasonSpans: LayoutSpan[] = seasons.map((season) => ({
    id: season.id,
    start: epochDayOf(season.startDate),
    end: epochDayOf(season.endDateExclusive),
  }));
  // One lane order for the whole period, so two spans that overlap keep the
  // same one above the other on every row they share.
  const order = new Map(
    stackIntervals([...itemSpans, ...seasonSpans]).placed.map((span) => [
      span.id,
      span.lane,
    ]),
  );
  const itemByKey = new Map(
    spanItems.map((item) => [calendarItemKey(item), item]),
  );
  const seasonById = new Map<string, CalendarPlantingSeason>(
    seasons.map((season) => [season.id, season]),
  );
  const milestones = new Map<string, { day: EpochDay; milestone: string }[]>();
  for (const item of items) {
    if (item.kind !== "planting") continue;
    const marks = milestones.get(item.id) ?? [];
    marks.push({ day: epochDayOf(item.startDate), milestone: item.milestone });
    milestones.set(item.id, marks);
  }
  const itemRuns = segment(itemSpans, placement);
  const seasonRuns = segment(seasonSpans, placement);

  // Single-day records, each on the day the read buckets it on.
  const chipsByRow = new Map<number, (RowChip & { draw: ChipDraw })[]>();
  if (!heat && width > 0) {
    const reach = Math.max(1, Math.floor(LABEL_REACH_PX / cellWidth));
    for (const item of items) {
      const key = calendarItemKey(item);
      if (spanKeys.has(key)) continue;
      if (item.kind === "planting") continue;
      if (item.kind === "shipment" && !drawsShipments) continue;
      const onRolledDay = rolled.keys.has(key);
      const planned = item.kind === "expense" && item.future;
      if (!onRolledDay && !planned) {
        const amount = Math.abs(spendOf(item));
        if (item.kind === "expense" && amount < SPEND_FLOOR[period].expense)
          continue;
        if (item.kind === "purchase" && amount < SPEND_FLOOR[period].purchase)
          continue;
      }
      const day = onRolledDay ? rolled.date : item.startDate;
      const cell = placement.position.get(epochDayOf(day));
      if (!cell) continue;
      const draw = chipDraw(item, day, today, onRolledDay);
      const rowChips = chipsByRow.get(cell.row) ?? [];
      rowChips.push({
        id: key,
        col: cell.col,
        priority: overviewChipPriority(item, today),
        want: Math.min(reach, Math.ceil(chipWidth(draw) / cellWidth)),
        draw,
      });
      chipsByRow.set(cell.row, rowChips);
    }
  }

  // Under a shade the tint is the subject: two project outlines at most.
  const runCap = heat ? HEAT_RUN_LANES : UNBOUNDED;
  const rowRun = (run: SpanRun, base: number): RowRun => ({
    id: run.id,
    from: run.from,
    to: run.to,
    priority: base - (order.get(run.id) ?? 0),
  });
  const monthTotals = monthTotalsOf(placement, summaries, shade, today);
  const staged = Array.from({ length: placement.rows }, (_, row) => {
    const cells = placement.cells.slice(row * cols, (row + 1) * cols);
    const blocked = cells.map((cell) => cell.out);
    const rowSeasons = seasonRuns.filter((run) => run.row === row);
    const seasonStack = stackRow(
      rowSeasons.map((run) => rowRun(run, 0)),
      [],
      cols,
      UNBOUNDED,
    );
    const merged = seasonStack.used > SEASON_LANES[period];
    const seasonLanes = merged ? 1 : seasonStack.used;
    const runs = itemRuns.filter((run) => run.row === row);
    const stackRuns = runs.map((run) =>
      rowRun(run, itemByKey.get(run.id)?.kind === "project" ? 2000 : 1000),
    );
    const chips = chipsByRow.get(row) ?? [];
    const need =
      seasonLanes +
      Math.min(
        runCap,
        stackRow(stackRuns, chips, cols, UNBOUNDED, { blocked }).used,
      );
    const months = cells.flatMap((cell) => {
      if (cell.out || cell.day === null || civilOfEpochDay(cell.day).day !== 1)
        return [];
      const total = monthTotals.get(plainDateOfEpochDay(cell.day).slice(0, 7));
      return total ? [total] : [];
    });
    const gutterLines = months.reduce(
      (lines, total) => lines + (total.planned ? 3 : 2),
      0,
    );
    const fixed =
      months.length > 1
        ? Math.max(ROW_FIXED_PX, 4 + gutterLines * LANE_PX - LANE_PX)
        : ROW_FIXED_PX;
    return {
      cells,
      months,
      fixed,
      blocked,
      rowSeasons,
      seasonStack,
      merged,
      seasonLanes,
      runs,
      stackRuns,
      chips,
      need,
    };
  });

  const fitted = fitRows(
    // An empty row still stands a lane tall, so its month total has room.
    staged.map((row) => ({
      lanes: Math.max(1, row.need),
      fixed: row.fixed,
    })),
    {
      height: Math.max(0, height - HEADER_PX),
      lanePitch: LANE_PX,
      minLanes: 1,
    },
  );

  const rows = staged.map((row, index): RowLayout => {
    const rowHeight = fitted.heights[index] ?? ROW_FIXED_PX + LANE_PX;
    const lanes = Math.max(
      0,
      Math.floor((rowHeight - ROW_FIXED_PX + 2) / LANE_PX),
    );
    // A tight row shares its lanes out: one stays free for single-day
    // records, spans take what they need of the rest, and planting seasons
    // take what is left (all of them, one merged bar, or a hairline).
    const reserve = row.chips.length > 0 && lanes >= 2 ? 1 : 0;
    const runLanes = Math.min(
      stackRow(row.stackRuns, [], cols, UNBOUNDED).used,
      lanes - reserve,
      runCap,
    );
    const spare = lanes - reserve - runLanes;
    const seasonMode =
      row.rowSeasons.length === 0
        ? "none"
        : !row.merged && spare >= row.seasonStack.used
          ? "each"
          : spare >= 1
            ? "merged"
            : "hairline";
    const seasonLanes =
      seasonMode === "each"
        ? row.seasonStack.used
        : seasonMode === "merged"
          ? 1
          : 0;
    const fits = stackRow(row.stackRuns, [], cols, runLanes).runs;
    const kept = row.runs.flatMap((run, runIndex) => {
      const stackRun = row.stackRuns[runIndex];
      return stackRun && (fits[runIndex]?.lane ?? -1) >= 0
        ? [{ run, stackRun }]
        : [];
    });
    const stack = stackRow(
      kept.map(({ stackRun }) => stackRun),
      row.chips,
      cols,
      lanes - seasonLanes,
      { blocked: row.blocked, relocate: true },
    );
    const overflow = [...stack.overflow];
    const overflowLate = overflow.map(() => false);
    // An overdue record without a line still marks its day's count.
    stack.chips.forEach((chip, chipIndex) => {
      if (chip.lane < 0 && row.chips[chipIndex]?.draw.tone === "late")
        overflowLate[chip.col] = true;
    });
    row.runs.forEach((run, runIndex) => {
      if ((fits[runIndex]?.lane ?? -1) < 0)
        overflow[run.from] = (overflow[run.from] ?? 0) + 1;
    });
    const placedRuns: PlacedRun[] = [];
    if (seasonMode === "merged" || seasonMode === "hairline") {
      const from = Math.min(...row.rowSeasons.map((run) => run.from));
      const to = Math.max(...row.rowSeasons.map((run) => run.to));
      placedRuns.push({
        key: `seasons:${index}`,
        from,
        to,
        lane: 0,
        firstDay: row.cells[from]?.day ?? range.start,
        clippedStart: row.rowSeasons.some(
          (run) => run.from === from && run.clippedStart,
        ),
        clippedEnd: row.rowSeasons.some(
          (run) => run.to === to && run.clippedEnd,
        ),
        draw: {
          type: "seasons",
          count: new Set(row.rowSeasons.map((run) => run.id)).size,
          hairline: seasonMode === "hairline",
        },
      });
    } else if (seasonMode === "each")
      row.rowSeasons.forEach((run, runIndex) => {
        const season = seasonById.get(run.id);
        const lane = row.seasonStack.runs[runIndex]?.lane ?? -1;
        if (!season || lane < 0) return;
        placedRuns.push({
          key: `season:${run.id}`,
          from: run.from,
          to: run.to,
          lane,
          firstDay: run.firstDay,
          clippedStart: run.clippedStart,
          // An open-ended season runs on past what the read saw.
          clippedEnd: run.clippedEnd || season.openEnded,
          draw: {
            type: "season",
            season,
            marks: (milestones.get(season.id) ?? []).filter(
              (mark) => mark.day >= run.firstDay && mark.day <= run.lastDay,
            ),
          },
        });
      });
    kept.forEach(({ run }, runIndex) => {
      const item = itemByKey.get(run.id);
      const lane = stack.runs[runIndex]?.lane ?? -1;
      if (!item || lane < 0) return;
      placedRuns.push({
        key: run.id,
        from: run.from,
        to: run.to,
        lane: seasonLanes + lane,
        firstDay: run.firstDay,
        clippedStart: run.clippedStart,
        clippedEnd: run.clippedEnd,
        draw: {
          type: "item",
          item,
          color: overviewItemColor(item, today),
          dashed: item.kind === "shipment",
          planned: item.kind === "project" && item.startDate > today,
        },
      });
    });
    const placedChips = stack.chips.flatMap((chip, chipIndex) => {
      const draw = row.chips[chipIndex]?.draw;
      return draw && chip.lane >= 0
        ? [
            {
              col: chip.col,
              span: chip.span,
              lane: seasonLanes + chip.lane,
              draw,
            },
          ]
        : [];
    });
    return {
      index,
      height: rowHeight,
      cells: row.cells,
      runs: placedRuns,
      chips: placedChips,
      overflow,
      overflowLate,
      months: row.months,
    };
  });
  return { placement, rows };
}

/** Each month's total for the shade in use, keyed `YYYY-MM`. */
function monthTotalsOf(
  placement: Placement,
  summaries: Readonly<Record<string, CalendarOverviewDay>>,
  shade: CalendarShade,
  today: string,
): Map<string, MonthTotal> {
  const byMonth = new Map<
    string,
    { day: string; summary: CalendarOverviewDay }[]
  >();
  const months: string[] = [];
  for (const day of placement.position.keys()) {
    const plain = plainDateOfEpochDay(day);
    const month = plain.slice(0, 7);
    if (!byMonth.has(month)) {
      byMonth.set(month, []);
      months.push(month);
    }
    const summary = summaries[plain];
    if (summary) byMonth.get(month)?.push({ day: plain, summary });
  }
  const totals = new Map<string, MonthTotal>();
  for (const month of months) {
    const held = byMonth.get(month) ?? [];
    const label = formatCalendarDay(`${month}-01`, "monthShort");
    const name = formatCalendarDay(`${month}-01`, "monthYearLong");
    if (shade === "cooking" || shade === "busyness") {
      const spec = CALENDAR_HEAT[shade];
      const count = held.reduce(
        (sum, { day, summary }) => sum + spec.value(summary, day, today),
        0,
      );
      const planned = held.reduce(
        (sum, { day, summary }) => sum + spec.planned(summary, day, today),
        0,
      );
      totals.set(month, {
        label,
        name,
        figure: spec.format(count),
        planned: planned ? `+${spec.format(planned)}` : null,
        spoken: `${name}: ${spec.spoken(count)}${planned ? `, ${spec.spoken(planned)} planned` : ""}`,
      });
      continue;
    }
    const total = sumCalendarDays(held.map(({ summary }) => summary));
    const figure = formatCompactCurrency(total.actualSpend);
    const planned = total.plannedSpend
      ? formatCompactCurrency(total.plannedSpend)
      : null;
    totals.set(month, {
      label,
      name,
      figure,
      planned: planned && total.plannedSpend > 0 ? `+${planned}` : planned,
      spoken: `${name}: ${CALENDAR_HEAT.spend.spoken(total.actualSpend)}${planned ? `, ${formatCurrency(total.plannedSpend)} planned` : ""}`,
    });
  }
  return totals;
}

/** The scroll container's own top and height, or the window's. */
function availableHeight(node: HTMLElement): number {
  let parent = node.parentElement;
  while (parent) {
    const { overflowY } = getComputedStyle(parent);
    if (
      (overflowY === "auto" || overflowY === "scroll") &&
      parent !== document.body &&
      parent !== document.documentElement
    )
      break;
    parent = parent.parentElement;
  }
  const rect = node.getBoundingClientRect();
  const top = parent
    ? rect.top - parent.getBoundingClientRect().top + parent.scrollTop
    : rect.top + window.scrollY;
  const viewport = parent ? parent.clientHeight : window.innerHeight;
  return Math.max(MIN_HEIGHT_PX, viewport - top - BOTTOM_GAP_PX);
}

/** The frame's width and the height left under it, kept current. */
function useFrameSize() {
  const ref = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState({ width: 0, height: 0 });
  useLayoutEffect(() => {
    const node = ref.current;
    if (!node) return;
    const measure = () => {
      const width = Math.floor(node.clientWidth);
      const height = Math.floor(availableHeight(node));
      setSize((previous) =>
        previous.width === width && previous.height === height
          ? previous
          : { width, height },
      );
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    if (node.parentElement) observer.observe(node.parentElement);
    window.addEventListener("resize", measure);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", measure);
    };
  }, []);
  return [ref, size] as const;
}

const weekdayLabel = (col: number, cellWidth: number) => {
  const name = WEEKDAYS[col % 7] ?? "";
  return cellWidth < 30
    ? name.slice(0, 1)
    : cellWidth < 90
      ? name.slice(0, 2)
      : name.slice(0, 3);
};

interface CalendarLongPeriodProps {
  period: CalendarLongPeriodKind;
  yearLayout?: CalendarYearLayout;
  /** First active day, a plain date. */
  start: string;
  /** Exclusive end, a plain date. */
  end: string;
  /** The overview's drawable records (`calendar.overview` items). */
  items: readonly CalendarOverviewItem[];
  /** The overview's day figures. */
  summaries: Readonly<Record<string, CalendarOverviewDay>>;
  plantingSeasons?: readonly CalendarPlantingSeason[];
  /** The late items the read bucketed on today, and that day. */
  rolled: { date: string; keys: ReadonlySet<string> };
  today: string;
  shade: CalendarShade;
  /** Whether meals are on screen: the cooking dots follow the Show filter. */
  showsMeals: boolean;
  selectedDay?: string;
  onSelectDay: (day: string) => void;
  /** A record opened under the day it was clicked on. */
  onInspect: (item: CalendarOverviewItem, day: string) => void;
  /** A planting opened from its season bar, which belongs to no one day. */
  onOpenSeason: (season: CalendarPlantingSeason) => void;
  renderPeek?: (day: string) => ReactNode;
  onNewProject: (range: CalendarDayRange) => void;
  /** The dragged range opened in the floating card. */
  onOpenRange: (range: CalendarDayRange) => void;
}

const NO_SEASONS: readonly CalendarPlantingSeason[] = [];
const NO_ITEMS: readonly CalendarOverviewItem[] = [];
const NO_SUMMARIES: Readonly<Record<string, CalendarOverviewDay>> = {};
const NOT_ROLLED = { date: "", keys: new Set<string>() };

/**
 * Three months, six months and a year as one weeks-aligned grid: a week, a
 * fortnight or four weeks to a row, Sunday first. Events draws the period's
 * records (long projects and planting seasons as bars, the rest as one-line
 * labels that spill into free days); the Spend, Cooking and Busy shades tint
 * each day instead and keep only the projects, outlined. A trailing gutter
 * totals each month on the row where it starts.
 *
 * Days are the keyboard's stops: arrows move, Enter opens the day in the
 * inspector, Space peeks. Records are reached through their day, so a year of
 * labels adds no tab stops.
 */
export function CalendarLongPeriod({
  period,
  yearLayout,
  start,
  end,
  items,
  summaries,
  plantingSeasons = NO_SEASONS,
  rolled,
  today,
  shade,
  showsMeals,
  selectedDay,
  onSelectDay,
  onInspect,
  onOpenSeason,
  renderPeek,
  onNewProject,
  onOpenRange,
}: CalendarLongPeriodProps) {
  const [frameRef, size] = useFrameSize();
  const layout = useMemo(
    () =>
      longPeriodLayout({
        period,
        yearLayout,
        start,
        end,
        items,
        summaries,
        plantingSeasons,
        rolled,
        today,
        shade,
        width: size.width,
        height: size.height,
      }),
    [
      period,
      yearLayout,
      start,
      end,
      items,
      summaries,
      plantingSeasons,
      rolled,
      today,
      shade,
      size.width,
      size.height,
    ],
  );
  const days = useMemo(
    () => [...layout.placement.position.keys()].map(plainDateOfEpochDay),
    [layout.placement],
  );
  const verticalDay = (day: string, direction: -1 | 1) => {
    const { position, cells, cols, rows } = layout.placement;
    const cell = position.get(epochDayOf(day));
    if (!cell) return undefined;
    for (
      let row = cell.row + direction;
      row >= 0 && row < rows;
      row += direction
    ) {
      const target = cells[row * cols + cell.col];
      if (target && !target.out && target.day !== null)
        return plainDateOfEpochDay(target.day);
    }
    return undefined;
  };
  const [range, setRange] = useState<CalendarDayRange | null>(null);

  return (
    <CalendarDayInteractionProvider
      days={days}
      verticalDay={verticalDay}
      today={today}
      selectedDay={selectedDay}
      onSelectDay={onSelectDay}
      range={range}
      onRangeChange={setRange}
      renderPeek={renderPeek}
    >
      <LongPeriodFrame
        frameRef={frameRef}
        period={period}
        layout={layout}
        width={size.width}
        summaries={summaries}
        today={today}
        shade={shade}
        showsMeals={showsMeals}
        onInspect={onInspect}
        onOpenSeason={onOpenSeason}
      />
      {range ? (
        <CalendarRangeBar
          range={range}
          summaries={summaries}
          today={today}
          onNewProject={() => onNewProject(range)}
          openLabel="Open range"
          onOpenAsList={() => {
            setRange(null);
            onOpenRange(range);
          }}
          onClear={() => setRange(null)}
        />
      ) : null}
    </CalendarDayInteractionProvider>
  );
}

/** The period's own frame while its records stream: dates, no figures. */
export function CalendarLongPeriodPlaceholder({
  period,
  yearLayout,
  start,
  end,
}: {
  period: CalendarLongPeriodKind;
  yearLayout?: CalendarYearLayout;
  start: string;
  end: string;
}) {
  const [frameRef, size] = useFrameSize();
  const layout = useMemo(
    () =>
      longPeriodLayout({
        period,
        yearLayout,
        start,
        end,
        items: NO_ITEMS,
        summaries: NO_SUMMARIES,
        plantingSeasons: NO_SEASONS,
        rolled: NOT_ROLLED,
        today: "",
        shade: "events",
        width: size.width,
        height: size.height,
      }),
    [period, yearLayout, start, end, size.width, size.height],
  );
  return (
    <LongPeriodFrame
      frameRef={frameRef}
      period={period}
      layout={layout}
      width={size.width}
      summaries={NO_SUMMARIES}
      today=""
      shade="events"
      showsMeals={false}
      busy
    />
  );
}

function LongPeriodFrame({
  frameRef,
  period,
  layout,
  width,
  summaries,
  today,
  shade,
  showsMeals,
  busy = false,
  onInspect,
  onOpenSeason,
}: {
  frameRef: React.RefObject<HTMLDivElement | null>;
  period: CalendarLongPeriodKind;
  layout: { placement: Placement; rows: RowLayout[] };
  width: number;
  summaries: Readonly<Record<string, CalendarOverviewDay>>;
  today: string;
  shade: CalendarShade;
  showsMeals: boolean;
  busy?: boolean;
  onInspect?: (item: CalendarOverviewItem, day: string) => void;
  onOpenSeason?: (season: CalendarPlantingSeason) => void;
}) {
  const { placement, rows } = layout;
  const { cols } = placement;
  const cellWidth = Math.max(1, (width - GUTTER_PX) / cols);
  const gridTemplateColumns = `repeat(${cols}, minmax(0, 1fr))`;
  const heat = shade === "events" ? null : shade;
  return (
    <div
      ref={frameRef}
      role="grid"
      aria-busy={busy || undefined}
      aria-label={
        placement.kind === "weeks"
          ? `${WEEKS_PER_ROW[period] === 1 ? "A week" : `${WEEKS_PER_ROW[period]} weeks`} to a row`
          : placement.kind === "months"
            ? "Month rows"
            : "Continuous days"
      }
      aria-colcount={cols + 1}
      data-testid="calendar-long-period"
      data-slot="calendar-long-period"
      data-shade={shade}
      className="flex min-w-0 flex-col overflow-hidden rounded-sheet border bg-sheet text-2xs"
    >
      <div
        role="row"
        className="flex flex-none border-b bg-well text-muted-foreground"
        style={{ height: HEADER_PX }}
      >
        <div className="grid min-w-0 flex-1" style={{ gridTemplateColumns }}>
          {Array.from({ length: cols }, (_, col) => (
            <div
              key={col}
              role="columnheader"
              aria-label={
                placement.kind === "weeks"
                  ? WEEKDAYS[col % 7]
                  : placement.kind === "continuous"
                    ? `Day column ${col + 1}`
                    : undefined
              }
              className={cn(
                "flex items-center justify-center font-semibold",
                placement.kind === "weeks" &&
                  (col % 7 === 0 || col % 7 === 6) &&
                  "text-muted-foreground/70",
                placement.kind === "weeks" &&
                  col % 7 === 0 &&
                  col > 0 &&
                  "border-s border-hairline-strong",
              )}
            >
              {placement.kind === "months"
                ? col + 1
                : placement.kind === "weeks"
                  ? weekdayLabel(col, cellWidth)
                  : null}
            </div>
          ))}
        </div>
        <div
          role="columnheader"
          className="flex flex-none items-center justify-end border-s px-2"
          style={{ width: GUTTER_PX }}
        >
          {heat ? CALENDAR_HEAT[heat].totalLabel : "spent"}
        </div>
      </div>
      {rows.map((row) => (
        <div
          key={row.index}
          role="row"
          className="flex flex-none border-b last:border-b-0"
          style={{ height: row.height }}
        >
          <div
            role="presentation"
            className="relative grid min-w-0 flex-1"
            style={{ gridTemplateColumns }}
          >
            {row.cells.map((cell) =>
              cell.day === null || cell.out ? (
                <div
                  key={cell.col}
                  role="gridcell"
                  aria-disabled
                  className={cn(
                    "min-w-0 bg-canvas px-1 text-muted-foreground/60",
                    cell.col > 0 && "border-s",
                  )}
                >
                  {cell.day === null ? null : (
                    <span className="leading-[18px] tabular-nums">
                      {civilOfEpochDay(cell.day).day}
                    </span>
                  )}
                </div>
              ) : (
                <LongPeriodDay
                  key={cell.col}
                  day={cell.day}
                  layoutKind={placement.kind}
                  col={cell.col}
                  cellWidth={cellWidth}
                  summary={summaries[plainDateOfEpochDay(cell.day)]}
                  today={today}
                  heat={heat}
                  showsMeals={showsMeals}
                  overflow={row.overflow[cell.col] ?? 0}
                  overflowLate={row.overflowLate[cell.col] ?? false}
                  firstOfRange={cell.day === placement.range.start}
                  busy={busy}
                />
              ),
            )}
            {row.runs.length + row.chips.length > 0 && (
              // Not a grid column: each day's cell names its own records, and
              // these lines are pointer shortcuts with no tab stops.
              <div
                aria-hidden
                className="pointer-events-none absolute inset-0 z-[1]"
              >
                {row.runs.map((run) => (
                  <LongPeriodRun
                    key={run.key}
                    run={run}
                    cols={cols}
                    outlined={heat !== null}
                    onInspect={onInspect}
                    onOpenSeason={onOpenSeason}
                  />
                ))}
                {row.chips.map((chip) => (
                  <LongPeriodChip
                    key={chip.draw.key}
                    chip={chip}
                    cols={cols}
                    cellWidth={cellWidth}
                    onInspect={onInspect}
                  />
                ))}
              </div>
            )}
          </div>
          <div
            role="rowheader"
            aria-label={
              row.months
                .map((month) => (busy ? month.name : month.spoken))
                .join(". ") || undefined
            }
            className="flex flex-none flex-col items-end overflow-hidden border-s bg-well px-2 pt-0.5 leading-4"
            style={{ width: GUTTER_PX }}
          >
            {row.months.map((month) => (
              <div key={month.name} className="flex flex-col items-end">
                <span className="text-xs font-semibold text-foreground">
                  {month.label}
                </span>
                {!busy && (
                  <span className="font-mono text-foreground-secondary tabular-nums">
                    {month.figure}
                  </span>
                )}
                {!busy && month.planned && row.height >= 52 && (
                  <span className="font-mono text-warning-ink tabular-nums">
                    {month.planned}
                  </span>
                )}
              </div>
            ))}
          </div>
        </div>
      ))}
    </div>
  );
}

/**
 * One day's header and speech as a single model: which parts fit, the figure
 * whole or a presence mark, and the sentence that names the same figure.
 */
function longPeriodDayModel({
  plain,
  dayOfMonth,
  weekday,
  cellWidth,
  layoutKind,
  monthLabel,
  isToday,
  summary,
  today,
  heat,
  meals,
  overflow,
  overflowLate,
  busy,
}: {
  plain: string;
  dayOfMonth: number;
  weekday: number;
  cellWidth: number;
  layoutKind: Placement["kind"];
  monthLabel: string | null;
  isToday: boolean;
  summary: CalendarOverviewDay | undefined;
  today: string;
  heat: CalendarHeatShade | null;
  meals: number;
  overflow: number;
  overflowLate: boolean;
  busy: boolean;
}) {
  const reading = heat
    ? calendarHeatReading(heat, summary, plain, today)
    : null;
  const figure = reading
    ? reading.figure
    : overflow > 0
      ? `+${overflow}`
      : null;
  const weekdayText =
    layoutKind === "continuous" ? weekdayLabel(weekday, cellWidth) : "";
  // Reserve the grid line and fractional column rounding. Tabular digits
  // take the same space even when the proportional glyph (e.g. 1) is narrow.
  const fit = fitDayHeader(cellWidth, {
    month: monthLabel ? textWidth(monthLabel, "bold") : 0,
    date: 7 * String(dayOfMonth).length + (isToday && cellWidth >= 40 ? 8 : 0),
    today: isToday,
    weekday: weekdayText ? textWidth(weekdayText) : 0,
    dots: meals > 0 ? Math.min(3, meals) : 0,
    figure: figure ? textWidth(figure, "mono") : 0,
  });
  const date = formatCalendarDay(plain, "weekdayLongMonthDay");
  const records = summary?.itemCount ?? 0;
  const spoken = busy
    ? `${date}, loading`
    : [
        date,
        reading?.spoken ?? null,
        countLabel(records, "record"),
        !reading && overflow > 0
          ? `${overflow} not shown${overflowLate ? ", including overdue" : ""}`
          : null,
        !reading && summary?.actualSpend
          ? `${formatCurrency(summary.actualSpend)} spent`
          : null,
        !reading && summary?.plannedSpend
          ? `${formatCurrency(summary.plannedSpend)} planned`
          : null,
        !reading && summary?.mealCount
          ? countLabel(summary.mealCount, "meal")
          : null,
      ]
        .filter(Boolean)
        .join(", ");
  return { reading, figure, weekdayText, fit, spoken };
}

const LongPeriodDay = memo(function LongPeriodDay({
  day,
  col,
  cellWidth,
  summary,
  today,
  heat,
  showsMeals,
  overflow,
  overflowLate,
  firstOfRange,
  layoutKind,
  busy,
}: {
  day: EpochDay;
  col: number;
  cellWidth: number;
  summary: CalendarOverviewDay | undefined;
  today: string;
  heat: CalendarHeatShade | null;
  showsMeals: boolean;
  overflow: number;
  overflowLate: boolean;
  firstOfRange: boolean;
  layoutKind: Placement["kind"];
  busy: boolean;
}) {
  const plain = plainDateOfEpochDay(day);
  const cell = useCalendarDayCell(plain);
  const civil = civilOfEpochDay(day);
  const weekday = (((day + 4) % 7) + 7) % 7;
  const weekend = weekday === 0 || weekday === 6;
  const monthStart = layoutKind !== "months" && civil.day === 1;
  const isToday = plain === today;
  const showsMonth = monthStart || (firstOfRange && layoutKind !== "months");
  const monthLabel = showsMonth ? formatCalendarDay(plain, "monthShort") : null;
  const meals = !heat && showsMeals ? (summary?.mealCount ?? 0) : 0;
  const { reading, figure, weekdayText, fit, spoken } = longPeriodDayModel({
    plain,
    dayOfMonth: civil.day,
    weekday,
    cellWidth,
    layoutKind,
    monthLabel,
    isToday,
    summary,
    today,
    heat,
    meals,
    overflow,
    overflowLate,
    busy,
  });
  const step = reading?.step ?? 0;
  // The fill is a class reading a variable, so a selected or dragged day's
  // own background (unlayered, in styles.css) still wins over the tint.
  const style: Record<string, string | undefined> = !heat
    ? {}
    : step > 0
      ? { "--day-fill": heatFill(heat, step) }
      : reading?.hatched
        ? { backgroundImage: heatHatch(heat) }
        : {};
  return (
    <div
      role="gridcell"
      aria-label={spoken}
      aria-current={isToday ? "date" : undefined}
      title={busy ? undefined : spoken}
      {...cell}
      className={cn(
        "relative min-w-0 cursor-default",
        col > 0 && "border-s",
        weekday === 0 && col > 0 && "border-hairline-strong",
        step > 0
          ? "bg-(--day-fill)"
          : !heat &&
              (weekend ? "bg-well/75" : civil.month % 2 === 0 && "bg-well/45"),
      )}
      style={style}
    >
      {monthStart && col > 0 && (
        <i
          aria-hidden
          className="pointer-events-none absolute inset-y-0 -start-px w-0.5 bg-foreground-secondary"
        />
      )}
      {isToday && (
        <i
          aria-hidden
          data-slot="calendar-long-today"
          className="pointer-events-none absolute inset-0 border-[1.5px] border-primary"
        />
      )}
      {heat && reading?.plannedMarker && (
        // Planned beside a recorded fill: a hatched corner the fill cannot hide.
        <i
          aria-hidden
          data-slot="calendar-long-planned"
          className="pointer-events-none absolute end-0 bottom-0 size-2.5 border-s border-t border-foreground/25"
          style={{ backgroundImage: heatHatch(heat) }}
        />
      )}
      <span
        aria-hidden
        className="pointer-events-none flex items-center overflow-hidden whitespace-nowrap"
        style={{
          height: DAY_HEADER_PX,
          ...(cellWidth < 40
            ? { gap: 1, paddingInline: 1 }
            : {
                gap: DAY_HEADER_GAP_PX,
                paddingInlineStart: DAY_HEADER_PADDING_PX - 3,
                paddingInlineEnd: 3,
              }),
        }}
      >
        {monthLabel && fit.month && (
          <span className="font-bold text-foreground">{monthLabel}</span>
        )}
        {fit.weekday && weekdayText && (
          <span className="text-muted-foreground">{weekdayText}</span>
        )}
        {fit.date && (
          <span
            className={cn(
              "font-medium tabular-nums",
              isToday
                ? cn(
                    "rounded-[4px] bg-primary font-semibold text-primary-foreground",
                    cellWidth >= 40 && "px-1",
                  )
                : heat
                  ? "text-foreground"
                  : "text-foreground-secondary",
            )}
          >
            {civil.day}
          </span>
        )}
        {fit.dots > 0 && (
          <span className="inline-flex gap-0.5">
            {Array.from({ length: fit.dots }, (_, index) => (
              <i
                key={index}
                className={cn(
                  "size-1 rounded-full",
                  plain <= today
                    ? "bg-domain-cook"
                    : "ring-1 ring-domain-cook ring-inset",
                )}
              />
            ))}
          </span>
        )}
        {figure && fit.figure === "whole" && (
          <span
            data-slot="calendar-long-figure"
            className={cn(
              "ms-auto flex-none font-mono tabular-nums",
              heat
                ? "text-foreground"
                : overflowLate
                  ? "font-semibold text-urgency"
                  : "text-muted-foreground",
            )}
          >
            {figure}
          </span>
        )}
        {figure && fit.figure === "mark" && (
          // The figure did not fit whole: a shape, not only a colour, says
          // there is one; the cell's name and title carry it exactly.
          <i
            data-slot="calendar-long-mark"
            className={cn(
              "ms-auto flex-none rounded-full",
              overflowLate ? "bg-urgency" : "bg-foreground",
            )}
            style={{
              width: DAY_MARK_PX,
              height: DAY_MARK_PX,
              ...(fit.corner
                ? { position: "absolute", right: 1, top: 14 }
                : {}),
            }}
          />
        )}
      </span>
    </div>
  );
});

const lanePosition = (from: number, span: number, lane: number, cols: number) =>
  ({
    left: `calc(${(from / cols) * 100}% + 2px)`,
    width: `calc(${(span / cols) * 100}% - 4px)`,
    top: DAY_HEADER_PX + lane * LANE_PX,
    height: LANE_PX - 1,
  }) satisfies CSSProperties;

const lineClassName =
  "pointer-events-auto absolute flex min-w-0 items-center overflow-hidden whitespace-nowrap leading-[15px] outline-none focus-visible:outline-2 focus-visible:-outline-offset-1 focus-visible:outline-ring";

const MILESTONE_CLASS: Record<string, string> = {
  sowed: "rounded-full bg-domain-garden",
  planned_transplant:
    "rotate-45 rounded-[1px] bg-sheet ring-2 ring-domain-garden ring-inset",
  transplanted: "rotate-45 rounded-[1px] bg-domain-garden",
  finished: "rounded-full bg-sheet ring-2 ring-domain-garden ring-inset",
};

function LongPeriodRun({
  run,
  cols,
  outlined,
  onInspect,
  onOpenSeason,
}: {
  run: PlacedRun;
  cols: number;
  /** A shade is on: the bar steps back to an outline over the tint. */
  outlined: boolean;
  onInspect?: (item: CalendarOverviewItem, day: string) => void;
  onOpenSeason?: (season: CalendarPlantingSeason) => void;
}) {
  const { draw } = run;
  const span = run.to - run.from;
  const position = lanePosition(run.from, span, run.lane, cols);
  const shape = cn(
    lineClassName,
    "rounded-[4px] px-1.5",
    run.clippedStart && "rounded-s-none",
    run.clippedEnd && "rounded-e-none",
  );
  if (draw.type === "seasons" && draw.hairline)
    return (
      <span
        role="img"
        aria-label={`${countLabel(draw.count, "planting")} in the ground`}
        title={`${countLabel(draw.count, "planting")} in the ground`}
        className="pointer-events-auto absolute h-0.5 rounded-full"
        style={{
          left: position.left,
          width: position.width,
          top: DAY_HEADER_PX - 2,
          backgroundColor:
            "color-mix(in oklab, var(--brand-domain-garden) 55%, transparent)",
        }}
      />
    );
  if (draw.type === "seasons")
    return (
      <span
        className={cn(shape, "text-foreground-secondary")}
        style={{
          ...position,
          backgroundColor:
            "color-mix(in oklab, var(--brand-domain-garden) 9%, var(--card))",
          boxShadow:
            "inset 0 0 0 1px color-mix(in oklab, var(--brand-domain-garden) 26%, transparent)",
        }}
      >
        <span className="truncate">
          {countLabel(draw.count, "planting")} in the ground
        </span>
      </span>
    );
  if (draw.type === "season") {
    const { season } = draw;
    return (
      <button
        type="button"
        tabIndex={-1}
        title={[season.title, season.locationName].filter(Boolean).join(" · ")}
        aria-label={`${season.title}, planting season`}
        onClick={() => onOpenSeason?.(season)}
        className={cn(
          shape,
          "cursor-pointer text-foreground transition-opacity duration-(--brand-motion-fast) hover:opacity-80",
        )}
        style={{
          ...position,
          backgroundColor:
            "color-mix(in oklab, var(--brand-domain-garden) 12%, var(--card))",
          boxShadow:
            "inset 0 0 0 1px color-mix(in oklab, var(--brand-domain-garden) 34%, transparent)",
        }}
      >
        <span className={cn("truncate", run.clippedStart && "opacity-70")}>
          {season.title}
        </span>
        {draw.marks.map((mark) => (
          <i
            key={`${mark.milestone}:${mark.day}`}
            aria-hidden
            className={cn(
              "absolute top-1/2 size-[7px] -translate-x-1/2 -translate-y-1/2",
              MILESTONE_CLASS[mark.milestone],
            )}
            style={{
              left: `${((mark.day - run.firstDay + 0.5) / span) * 100}%`,
            }}
          />
        ))}
      </button>
    );
  }
  const { item, color } = draw;
  const style: CSSProperties =
    item.kind === "event"
      ? { ...position, ...overviewEventStyle(item) }
      : outlined
        ? {
            ...position,
            boxShadow: "inset 0 0 0 1px var(--foreground-secondary)",
          }
        : draw.dashed
          ? {
              ...position,
              border: `1px dashed color-mix(in oklab, ${color} 60%, transparent)`,
            }
          : {
              ...position,
              boxShadow: `inset 0 0 0 1px color-mix(in oklab, ${color} 38%, transparent)`,
              ...(draw.planned
                ? {
                    backgroundImage: `repeating-linear-gradient(135deg, color-mix(in oklab, ${color} 14%, var(--card)) 0 4px, transparent 4px 7px)`,
                  }
                : {
                    backgroundColor: `color-mix(in oklab, ${color} 14%, var(--card))`,
                  }),
            };
  return (
    <button
      type="button"
      tabIndex={-1}
      title={item.kind === "event" ? overviewEventLabel(item) : item.title}
      aria-label={
        item.kind === "event"
          ? overviewEventLabel(item)
          : `${item.title}, ${item.kind}`
      }
      onClick={() => onInspect?.(item, plainDateOfEpochDay(run.firstDay))}
      className={cn(
        shape,
        "cursor-pointer text-foreground transition-opacity duration-(--brand-motion-fast) hover:opacity-80",
        item.kind === "project" ? "font-semibold" : "font-medium",
        draw.dashed && "text-foreground-secondary",
        item.kind === "event" && calendarEventClass,
      )}
      style={style}
    >
      {item.kind === "shipment" && (
        <ShipmentIcon aria-hidden className="me-1 size-2.5 flex-none" />
      )}
      <span
        className={cn("truncate", run.clippedStart && "font-medium opacity-70")}
      >
        {chipTitle(item)}
      </span>
    </button>
  );
}

const AMOUNT_TONE = {
  default: "text-foreground-secondary",
  warning: "text-warning-ink",
  positive: "text-positive",
} as const;

function LongPeriodChip({
  chip,
  cols,
  cellWidth,
  onInspect,
}: {
  chip: PlacedChip;
  cols: number;
  cellWidth: number;
  onInspect?: (item: CalendarOverviewItem, day: string) => void;
}) {
  const { draw } = chip;
  const Mark = draw.mark;
  const event = draw.item.kind === "event" ? draw.item : undefined;
  // An amount shows whole or not at all: the label and title still say it.
  const room = chip.span * cellWidth - 3 - CHIP_CHROME_PX;
  const showsAmount =
    draw.amount !== null && textWidth(draw.amount, "mono") + 4 <= room;
  const suffixRoom =
    room -
    (showsAmount && draw.amount ? textWidth(draw.amount, "mono") + 4 : 0);
  const showsSuffix =
    draw.suffix && textWidth(draw.suffix, "mono") + 6 <= suffixRoom;
  return (
    <button
      type="button"
      tabIndex={-1}
      title={draw.label}
      aria-label={draw.label}
      onClick={() => onInspect?.(draw.item, draw.day)}
      className={cn(
        lineClassName,
        event && calendarEventClass,
        "cursor-pointer gap-1 rounded-[3px] ps-0.5 pe-1 text-start hover:bg-well",
        draw.tone === "late"
          ? "font-semibold text-urgency"
          : draw.tone === "muted"
            ? "text-muted-foreground"
            : "text-foreground",
      )}
      style={{
        ...lanePosition(chip.col, chip.span, chip.lane, cols),
        ...(event ? overviewEventStyle(event) : undefined),
        left: `calc(${(chip.col / cols) * 100}% + 1px)`,
        width: `calc(${(chip.span / cols) * 100}% - 3px)`,
      }}
    >
      {Mark ? (
        <Mark
          aria-hidden
          className="size-2.5 flex-none"
          style={draw.tone === "default" ? { color: draw.color } : undefined}
        />
      ) : !event ? (
        <i
          aria-hidden
          className="mx-0.5 size-1.5 flex-none rounded-full"
          style={{ backgroundColor: draw.color }}
        />
      ) : null}
      {draw.amount && showsAmount && (
        <span
          className={cn(
            "flex-none font-mono tabular-nums",
            draw.tone === "late"
              ? "text-urgency"
              : AMOUNT_TONE[draw.amountTone],
          )}
        >
          {draw.amount}
        </span>
      )}
      <span className="min-w-0 truncate">{chipTitle(draw.item)}</span>
      {showsSuffix && (
        <span className="flex-none font-mono tabular-nums">{draw.suffix}</span>
      )}
    </button>
  );
}

/**
 * The shade control and, when a shade is on, its scale: five steps of one
 * hue from less to more, and the hatch that marks what is only planned.
 */
export function CalendarShadeControl({
  shade,
  onShadeChange,
}: {
  shade: CalendarShade;
  onShadeChange: (shade: CalendarShade) => void;
}) {
  const heat = shade === "events" ? null : shade;
  const spec = heat ? CALENDAR_HEAT[heat] : null;
  const steps = spec ? spec.bins : [];
  return (
    <span className="ms-auto flex flex-wrap items-center gap-x-3 gap-y-1">
      {heat && spec && (
        <span
          role="img"
          aria-label={calendarHeatLegend(heat)}
          title={calendarHeatLegend(heat)}
          className="flex items-center gap-1.5 text-2xs whitespace-nowrap text-muted-foreground"
        >
          <span>
            <b className="font-semibold text-foreground">{spec.label}</b>{" "}
            {spec.unit}
            {spec.excludes ? ` (not ${spec.excludes})` : null}
          </span>
          <span>Less</span>
          <span className="flex gap-0.5">
            {steps.map((bin) => (
              <i
                key={bin.step}
                title={bin.tick}
                className="h-2.5 w-5 rounded-[2px] border border-foreground/12"
                style={{ backgroundColor: heatFill(heat, bin.step) }}
              />
            ))}
          </span>
          <span>More</span>
          {spec.plannedLabel && (
            <span className="ms-1 flex items-center gap-1.5">
              <i
                className="h-2.5 w-5 rounded-[2px] border border-foreground/12"
                style={{ backgroundImage: heatHatch(heat) }}
              />
              Planned
            </span>
          )}
        </span>
      )}
      <Picker
        mode="segmented"
        label="Shade days by"
        options={CALENDAR_SHADE_OPTIONS}
        value={shade}
        onValueChange={(value) => {
          const next = CALENDAR_SHADE_OPTIONS.find(
            (option) => option.value === value,
          );
          if (next) onShadeChange(next.value);
        }}
      />
    </span>
  );
}
