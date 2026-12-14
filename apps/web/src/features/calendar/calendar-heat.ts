import type { CalendarDaySummary } from "@cubby/schemas/calendar";

import { formatCompactCurrency, formatCount } from "~/lib/number-format";

/** How the long periods shade their days (`?shade=`); Events draws records. */
export type CalendarShade = "events" | "spend" | "cooking" | "busyness";
export type CalendarHeatShade = Exclude<CalendarShade, "events">;

export const CALENDAR_SHADE_OPTIONS = [
  { value: "events", label: "Events" },
  { value: "spend", label: "Spend" },
  { value: "cooking", label: "Cooking" },
  { value: "busyness", label: "Busy" },
] as const satisfies readonly { value: CalendarShade; label: string }[];

/** One of the five `--brand-heat-*` steps; 0 is an unshaded day. */
export type HeatStep = 0 | 1 | 2 | 3 | 4 | 5;

/** What a day's figure is read against. */
export type CalendarHeatContext = {
  /** Splits what happened from what is planned. */
  today: string;
  allDayEventKeys?: ReadonlySet<string>;
  /** Records that cover more than one day, by item key, with their first day. */
  spanStart: ReadonlyMap<string, string>;
};

type HeatBin = { from: number; step: Exclude<HeatStep, 0>; tick: string };

type CalendarHeatSpec = {
  label: string;
  /** What one day's figure counts, for the legend. */
  unit: string;
  /** The gutter's column heading: what a month's total counts. */
  totalLabel: string;
  /** The hue mixed into Sheet. */
  hue: string;
  /**
   * Lower bounds, ascending. A day takes the step of the last bin it reaches,
   * so the top bin caps the scale: one rent payment cannot wash out a month
   * of groceries.
   */
  bins: readonly HeatBin[];
  /** The day's figure. */
  value: (
    summary: CalendarDaySummary,
    day: string,
    context: CalendarHeatContext,
  ) => number;
  /** What the day still plans, drawn hatched when nothing is recorded. */
  planned: (
    summary: CalendarDaySummary,
    day: string,
    context: CalendarHeatContext,
  ) => number;
  format: (value: number) => string;
};

/**
 * Records on a day other than its meals, from the server's day bucket. A
 * record that runs for days counts once, on the day it starts: a project
 * that lasts all year would otherwise make every day look busy.
 */
const recordsOtherThanMeals = (
  summary: CalendarDaySummary,
  day: string,
  { spanStart, allDayEventKeys }: CalendarHeatContext,
) =>
  summary.itemIds.reduce((count, key) => {
    if (key.startsWith("meal:") || allDayEventKeys?.has(key)) return count;
    const start = spanStart.get(key);
    return start === undefined || start === day ? count + 1 : count;
  }, 0);

/**
 * Spend steps widen roughly as the square root of the amount and stop at
 * $1,500, as round figures a legend can name. The same thresholds serve every
 * period, so a shade means the same in a quarter and in a year.
 */
export const CALENDAR_HEAT: Record<CalendarHeatShade, CalendarHeatSpec> = {
  spend: {
    label: "Spend",
    unit: "per day",
    totalLabel: "spent",
    hue: "var(--brand-domain-finance)",
    bins: [
      { from: 1, step: 1, tick: "$1" },
      { from: 100, step: 2, tick: "$100" },
      { from: 250, step: 3, tick: "$250" },
      { from: 500, step: 4, tick: "$500" },
      { from: 1500, step: 5, tick: "$1.5k+" },
    ],
    value: (summary) => summary.actualSpend,
    planned: (summary) => summary.plannedSpend,
    format: formatCompactCurrency,
  },
  cooking: {
    label: "Cooking",
    unit: "meals per day",
    totalLabel: "cooked",
    hue: "var(--brand-domain-cook)",
    bins: [
      { from: 1, step: 2, tick: "1" },
      { from: 2, step: 4, tick: "2" },
      { from: 3, step: 5, tick: "3+" },
    ],
    value: (summary, day, { today }) => (day <= today ? summary.mealCount : 0),
    planned: (summary, day, { today }) => (day > today ? summary.mealCount : 0),
    format: formatCount,
  },
  busyness: {
    label: "Busy",
    unit: "records per day",
    totalLabel: "records",
    hue: "var(--brand-domain-plan)",
    bins: [
      { from: 1, step: 1, tick: "1" },
      { from: 2, step: 2, tick: "2" },
      { from: 3, step: 3, tick: "3" },
      { from: 4, step: 4, tick: "4" },
      { from: 5, step: 5, tick: "5+" },
    ],
    value: recordsOtherThanMeals,
    planned: () => 0,
    format: formatCount,
  },
};

/** The step a day's figure shades to; nothing, a refund or a credit is 0. */
export function heatStep(shade: CalendarHeatShade, value: number): HeatStep {
  let step: HeatStep = 0;
  for (const bin of CALENDAR_HEAT[shade].bins)
    if (value >= bin.from) step = bin.step;
  return step;
}

/** A step's fill: the shade's hue mixed into Sheet by the step's token. */
export const heatFill = (shade: CalendarHeatShade, step: HeatStep) =>
  step === 0
    ? undefined
    : `color-mix(in oklab, ${CALENDAR_HEAT[shade].hue} var(--brand-heat-${step}), var(--card))`;

/** Planned and nothing recorded yet: the middle step, hatched over the cell. */
export const heatHatch = (shade: CalendarHeatShade) =>
  `repeating-linear-gradient(135deg, color-mix(in oklab, ${CALENDAR_HEAT[shade].hue} var(--brand-heat-3), transparent) 0 2px, transparent 2px 6px)`;
