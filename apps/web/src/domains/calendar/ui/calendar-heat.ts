import type { CalendarOverviewDay } from "@cubby/schemas/calendar";
import { countLabel } from "@cubby/schemas/values/pluralize";

import {
  formatCompactCurrency,
  formatCount,
  formatCurrency,
} from "~/lib/number-format";

/**
 * How the long periods shade their days (`?shade=`). `events` keeps its URL
 * value and draws the period's items; the others tint each day.
 */
export type CalendarShade = "events" | "spend" | "cooking" | "busyness";
export type CalendarHeatShade = Exclude<CalendarShade, "events">;

export const CALENDAR_SHADE_OPTIONS = [
  { value: "events", label: "Items" },
  { value: "spend", label: "Spend" },
  { value: "cooking", label: "Meals" },
  { value: "busyness", label: "Busy" },
] as const satisfies readonly { value: CalendarShade; label: string }[];

/** One of the five `--brand-heat-*` steps; 0 is an unshaded day. */
export type HeatStep = 0 | 1 | 2 | 3 | 4 | 5;

/** The day figures a shade reads. */
export type CalendarHeatDay = Pick<
  CalendarOverviewDay,
  "actualSpend" | "plannedSpend" | "mealCount" | "busyCount"
>;

type HeatBin = { from: number; step: Exclude<HeatStep, 0>; tick: string };

type CalendarHeatSpec = {
  label: string;
  /** What one day's figure counts, for the legend. */
  unit: string;
  /** What the figure leaves out, said wherever the scale is explained. */
  excludes?: string;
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
  /** The day's recorded figure: the one value colour, legend and speech use. */
  value: (day: CalendarHeatDay, date: string, today: string) => number;
  /** What the day still plans, hatched or marked beside the recorded fill. */
  planned: (day: CalendarHeatDay, date: string, today: string) => number;
  /** The figure as a cell or gutter shows it; never truncated. */
  format: (value: number) => string;
  /** The figure as a sentence says it, unit included. */
  spoken: (value: number) => string;
  /** What `planned` is called aloud and in the legend; absent when it is always 0. */
  plannedLabel?: string;
};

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
    value: (day) => day.actualSpend,
    planned: (day) => day.plannedSpend,
    format: formatCompactCurrency,
    spoken: (value) =>
      value < 0
        ? `${formatCurrency(-value)} refunded`
        : `${formatCurrency(value)} spent`,
    plannedLabel: "planned",
  },
  cooking: {
    label: "Meals",
    unit: "meals per day",
    totalLabel: "meals",
    hue: "var(--brand-domain-cook)",
    bins: [
      { from: 1, step: 2, tick: "1" },
      { from: 2, step: 4, tick: "2" },
      { from: 3, step: 5, tick: "3+" },
    ],
    // Meals dated up to today are logged; later ones are only planned.
    value: (day, date, today) => (date <= today ? day.mealCount : 0),
    planned: (day, date, today) => (date > today ? day.mealCount : 0),
    format: formatCount,
    spoken: (value) => countLabel(value, "meal"),
    plannedLabel: "planned",
  },
  busyness: {
    label: "Busy",
    unit: "records per day",
    excludes: "meals, all-day events and ongoing spans",
    totalLabel: "records",
    hue: "var(--brand-domain-plan)",
    bins: [
      { from: 1, step: 1, tick: "1" },
      { from: 2, step: 2, tick: "2" },
      { from: 3, step: 3, tick: "3" },
      { from: 4, step: 4, tick: "4" },
      { from: 5, step: 5, tick: "5+" },
    ],
    value: (day) => day.busyCount,
    planned: () => 0,
    format: formatCount,
    spoken: (value) => countLabel(value, "busy record"),
  },
};

/** The step a day's figure shades to; nothing, a refund or a credit is 0. */
function heatStep(shade: CalendarHeatShade, value: number): HeatStep {
  let step: HeatStep = 0;
  for (const bin of CALENDAR_HEAT[shade].bins)
    if (value >= bin.from) step = bin.step;
  return step;
}

/** A shade's recorded figure as a cell shows it, a negative with a true minus. */
const heatFigure = (shade: CalendarHeatShade, value: number) => {
  const spec = CALENDAR_HEAT[shade];
  return value < 0 ? `−${spec.format(-value)}` : spec.format(value);
};

/**
 * One day under a shade, the single reading behind its fill, its figure, its
 * planned marker and what it says aloud.
 */
export function calendarHeatReading(
  shade: CalendarHeatShade,
  day: CalendarHeatDay | undefined,
  date: string,
  today: string,
) {
  const spec = CALENDAR_HEAT[shade];
  const value = day ? spec.value(day, date, today) : 0;
  const planned = day ? spec.planned(day, date, today) : 0;
  const step = heatStep(shade, value);
  const spokenParts = [
    `${spec.label}: ${spec.spoken(value)}`,
    planned !== 0 && spec.plannedLabel
      ? shade === "spend"
        ? `${formatCurrency(planned)} planned`
        : `${spec.spoken(planned)} ${spec.plannedLabel}`
      : null,
  ].filter(Boolean);
  return {
    value,
    planned,
    step,
    figure: value !== 0 ? heatFigure(shade, value) : null,
    /** Planned beside a recorded fill, which would otherwise hide the hatch. */
    plannedMarker: planned !== 0 && step > 0,
    /** Planned with nothing recorded: the cell is hatched. */
    hatched: planned !== 0 && step === 0,
    spoken: spokenParts.join(", "),
  };
}

/** The legend's sentence for a shade's scale. */
export function calendarHeatLegend(shade: CalendarHeatShade) {
  const spec = CALENDAR_HEAT[shade];
  return [
    `${spec.label} ${spec.unit}`,
    spec.excludes ? `, not counting ${spec.excludes}` : "",
    `, from less to more: ${spec.bins.map((bin) => bin.tick).join(", ")}`,
    spec.plannedLabel
      ? `. Hatched days and corner marks are ${spec.plannedLabel}`
      : "",
  ].join("");
}

/** A step's fill: the shade's hue mixed into Sheet by the step's token. */
export const heatFill = (shade: CalendarHeatShade, step: HeatStep) =>
  step === 0
    ? undefined
    : `color-mix(in oklab, ${CALENDAR_HEAT[shade].hue} var(--brand-heat-${step}), var(--card))`;

/** Planned and nothing recorded yet: the middle step, hatched over the cell. */
export const heatHatch = (shade: CalendarHeatShade) =>
  `repeating-linear-gradient(135deg, color-mix(in oklab, ${CALENDAR_HEAT[shade].hue} var(--brand-heat-3), transparent) 0 2px, transparent 2px 6px)`;
