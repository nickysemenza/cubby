import { z } from "zod";

import {
  PLOT_FORMULA_MAX_FORMULAS,
  plotFormulaRequestSchema,
  type PlotFormulaExpression,
  type PlotFormulaNode,
  type PlotFormulaRequest,
} from "./plot-formula";
import {
  plotCompareModeSchema,
  plotDomainSchema,
  plotGranularitySchema,
  plotGroupBySchema,
  plotLayoutModeSchema,
  type PlotCompareMode,
  type PlotDomain,
  type PlotGranularity,
  type PlotGroupBy,
  type PlotLayoutMode,
} from "./plot-primitives";

/**
 * Starter recipe library and versioned URL codec for Cubby charts (master spec section 4).
 *
 * Zero runtime imports of `./plot` — metric IDs are validated against live
 * `PLOT_METRICS` in tests and at catalog composition time.
 */

export const PLOT_FORMULA_URL_VERSION = 1 as const;
export const PLOT_FORMULA_URL_MAX_LENGTH = 2048;

const plotStarterAvailabilitySchema = z.enum([
  "available",
  "needs_base_measure",
  "blocked_evidence",
]);

/** Minimal typed series request spec stored inside starter definitions and URLs. */
const plotStarterSeriesSpecSchema = z.object({
  seriesKey: z.string().min(1).max(64).optional(),
  metric: z.string().min(1).max(128),
  groupBy: plotGroupBySchema.nullish(),
  topN: z.number().int().min(1).max(20).optional(),
});
export type PlotStarterSeriesSpec = z.infer<typeof plotStarterSeriesSpecSchema>;

const plotFormulaStarterSchema = z.object({
  id: z
    .string()
    .min(1)
    .max(64)
    .regex(/^[a-z0-9-]+$/, "Starter ID must be kebab-case"),
  title: z.string().min(1).max(100),
  description: z.string().min(1).max(240),
  domain: plotDomainSchema,
  featured: z.boolean(),
  availability: plotStarterAvailabilitySchema,
  /** Required when availability is not `"available"` — explains why and next action. */
  unavailableReason: z.string().min(1).max(240).optional(),
  nextAction: z.string().min(1).max(240).optional(),
  defaultDays: z.number().int().positive().max(7305),
  granularity: plotGranularitySchema,
  layout: plotLayoutModeSchema,
  compare: plotCompareModeSchema,
  requiresHealthAccess: z.boolean(),
  series: z.array(plotStarterSeriesSpecSchema).min(1).max(6),
  formulas: z
    .array(plotFormulaRequestSchema)
    .max(PLOT_FORMULA_MAX_FORMULAS)
    .default([]),
});
export type PlotFormulaStarter = z.infer<typeof plotFormulaStarterSchema>;

/** Appends its nodes to the flat expression and returns its own index. */
type Build = (nodes: PlotFormulaNode[]) => number;
const push = (nodes: PlotFormulaNode[], node: PlotFormulaNode) =>
  nodes.push(node) - 1;

const ref =
  (requestId: string, label: string, breakdownKey?: string): Build =>
  (nodes) => {
    const seen = nodes.findIndex(
      (n) =>
        n.op === "ref" &&
        n.requestId === requestId &&
        n.breakdownKey === breakdownKey,
    );
    return seen >= 0
      ? seen
      : push(nodes, {
          op: "ref",
          requestId,
          ...(breakdownKey && { breakdownKey }),
          label,
        });
  };
const sub =
  (left: Build, right: Build): Build =>
  (nodes) =>
    push(nodes, { op: "sub", left: left(nodes), right: right(nodes) });
const abs =
  (input: Build): Build =>
  (nodes) =>
    push(nodes, { op: "abs", input: input(nodes) });
const change =
  (input: Build, offset: number): Build =>
  (nodes) =>
    push(nodes, {
      op: "change",
      input: input(nodes),
      offset,
      mode: "absolute",
    });
const rollingMean =
  (input: Build, window: number): Build =>
  (nodes) =>
    push(nodes, {
      op: "rolling_mean",
      input: input(nodes),
      window,
      requireCurrent: true,
      minCoverage: 0.5,
    });
const ratio =
  (numerator: Build, denominator: Build, scale: "unit" | "percent"): Build =>
  (nodes) =>
    push(nodes, {
      op: "ratio",
      numerator: numerator(nodes),
      denominator: denominator(nodes),
      mode: "ratio_of_sums",
      scale,
    });
/** Explore compares formulas as JSON, so `nodes` must stay ahead of `root`. */
const formula = (build: Build): PlotFormulaExpression => {
  const nodes: PlotFormulaNode[] = [];
  const root = build(nodes);
  return { nodes, root };
};

const STARTER_DEFAULTS = {
  featured: false,
  availability: "available",
  defaultDays: 365,
  granularity: "month",
  layout: "overlay",
  compare: "none",
  requiresHealthAccess: false,
} as const;
const PERSONAL_DEFAULTS = {
  defaultDays: 60,
  granularity: "day",
  requiresHealthAccess: true,
} as const;
const DOMAIN_DEFAULTS: Partial<
  Record<PlotDomain, Partial<PlotFormulaStarter>>
> = {
  health: PERSONAL_DEFAULTS,
  coaching: PERSONAL_DEFAULTS,
  system: { defaultDays: 30, granularity: "day" },
};

type StarterInput = Pick<
  PlotFormulaStarter,
  "id" | "title" | "description" | "domain"
> &
  Partial<Omit<PlotFormulaStarter, "series">> & {
    series: readonly (readonly [
      seriesKey: string,
      metric: string,
      groupBy?: PlotGroupBy,
      topN?: number,
    ])[];
  };
const starter = ({ series, ...rest }: StarterInput): PlotFormulaStarter => ({
  ...STARTER_DEFAULTS,
  ...DOMAIN_DEFAULTS[rest.domain],
  formulas: [],
  ...rest,
  series: series.map(([seriesKey, metric, groupBy, topN]) => ({
    seriesKey,
    metric,
    ...(groupBy && { groupBy }),
    ...(topN && { topN }),
  })),
});

/**
 * Canonical starter recipe catalog across all six families in master spec section 4.
 * Non-available recipes are classified with explicit reasons and next actions;
 * use `SHIPPED_PLOT_STARTERS` for user-facing runnable starters.
 */
export const PLOT_FORMULA_STARTERS: readonly PlotFormulaStarter[] = [
  // ── Shipping ──────────────────────────────────────────────────────────────
  starter({
    id: "shipping-transit-spread",
    title: "Transit p90 − p50 spread",
    description:
      "Tail latency spread in hours between p90 and median verified carrier transit.",
    domain: "shipments",
    featured: true,
    series: [
      ["p90", "shipment.transit_p90_hours"],
      ["p50", "shipment.transit_p50_hours"],
    ],
    formulas: [
      {
        id: "transit-spread",
        label: "Transit p90 − p50 spread",
        shortLabel: "p90 − p50",
        description: "Tail spread above median verified carrier transit.",
        expression: formula(
          sub(ref("p90", "Transit p90"), ref("p50", "Transit p50")),
        ),
      },
    ],
  }),
  starter({
    id: "shipping-carrier-volume",
    title: "Carrier volume & share",
    description: "Monthly incoming shipments grouped by carrier.",
    domain: "shipments",
    featured: true,
    layout: "breakdown",
    series: [["shipments", "shipment.count", "carrier", 7]],
  }),
  starter({
    id: "shipping-status-mix",
    title: "Shipment status mix",
    description: "Monthly shipment volume broken down by delivery status.",
    domain: "shipments",
    defaultDays: 180,
    layout: "breakdown",
    series: [["shipments", "shipment.count", "shipmentStatus", 7]],
  }),
  starter({
    id: "shipping-verified-transit",
    title: "Verified carrier transit (p50 & p90)",
    description: "Evidence-backed hours from carrier possession to delivery.",
    domain: "shipments",
    layout: "lanes",
    series: [
      ["p50", "shipment.transit_p50_hours", "carrier", 6],
      ["p90", "shipment.transit_p90_hours", "carrier", 6],
    ],
  }),
  starter({
    id: "shipping-order-to-delivery",
    title: "Order to package delivery",
    description:
      "Median and p90 calendar days from linked purchase date to confirmed delivery.",
    domain: "shipments",
    featured: true,
    layout: "lanes",
    series: [
      ["p50", "shipment.order_to_delivery_p50_days"],
      ["p90", "shipment.order_to_delivery_p90_days"],
    ],
  }),
  starter({
    id: "shipping-notice-to-delivery",
    title: "Shipping notice to delivery",
    description:
      "Median and p90 calendar days from first qualifying dispatch notice to confirmed delivery.",
    domain: "shipments",
    series: [
      ["p50", "shipment.notice_to_delivery_p50_days"],
      ["p90", "shipment.notice_to_delivery_p90_days"],
    ],
  }),
  starter({
    id: "shipping-order-to-delivery-spread",
    title: "Order-to-delivery p90 − p50 spread",
    description:
      "Tail wait spread in calendar days between p90 and median order-to-delivery.",
    domain: "shipments",
    series: [
      ["p90", "shipment.order_to_delivery_p90_days"],
      ["p50", "shipment.order_to_delivery_p50_days"],
    ],
    formulas: [
      {
        id: "order-delivery-spread",
        label: "Order-to-delivery p90 − p50 spread",
        shortLabel: "p90 − p50 (d)",
        description: "Tail spread above median order-to-delivery wait in days.",
        expression: formula(
          sub(ref("p90", "Order wait p90"), ref("p50", "Order wait p50")),
        ),
      },
    ],
  }),
  starter({
    id: "shipping-unknown-carrier-rate",
    title: "Unknown carrier rate",
    description:
      "Share of incoming shipments with no identified carrier over time.",
    domain: "shipments",
    availability: "needs_base_measure",
    unavailableReason:
      "Grouped carrier slices omit the unresolved bucket when zero shipments lack a carrier, causing missing_dependency instead of 0%.",
    nextAction:
      "Expose a zero-filled shipment.unknown_carrier_count measure or starter series filters before enabling.",
    series: [["shipments", "shipment.count", "carrier"]],
  }),
  starter({
    id: "shipping-verified-coverage",
    title: "Verified carrier coverage",
    description:
      "Share of delivered packages with exact carrier possession and delivery timestamps.",
    domain: "shipments",
    availability: "needs_base_measure",
    unavailableReason:
      "Per-bucket sampleCounts and eligibleCounts live in series metadata and are not formula-addressable base series.",
    nextAction:
      "Expose shipment.verified_transit_eligible_count and shipment.delivered_count base measures.",
    series: [["p50", "shipment.transit_p50_hours"]],
  }),

  // ── Money ─────────────────────────────────────────────────────────────────
  starter({
    id: "money-refund-rate",
    title: "Refund rate (|credits| ÷ gross)",
    description:
      "Share of gross spending offset by credits and refunds (ratio of sums).",
    domain: "finance",
    featured: true,
    series: [
      ["credits", "expense.spending_credits"],
      ["gross", "expense.spending_gross"],
    ],
    formulas: [
      {
        id: "refund-rate",
        label: "Refund rate",
        shortLabel: "Refund %",
        description: "Absolute credits divided by gross spend.",
        semanticTone: "positive",
        expression: formula(
          ratio(
            abs(ref("credits", "Credits")),
            ref("gross", "Gross spend"),
            "percent",
          ),
        ),
      },
    ],
  }),
  starter({
    id: "money-daily-pace-28d",
    title: "28-day daily spending pace",
    description:
      "Trailing 28-day rolling mean of daily net spending with current-day requirement.",
    domain: "finance",
    featured: true,
    defaultDays: 180,
    granularity: "day",
    series: [["net", "expense.spending_net"]],
    formulas: [
      {
        id: "daily-pace-28d",
        label: "28-day daily pace",
        shortLabel: "28d pace",
        description: "Trailing 28-day average daily net spend.",
        expression: formula(rollingMean(ref("net", "Net spend"), 28)),
      },
    ],
  }),
  starter({
    id: "money-avg-expense-size",
    title: "Average spend per expense",
    description:
      "Net spending divided by distinct expense count (ratio of sums).",
    domain: "finance",
    series: [
      ["net", "expense.spending_net"],
      ["count", "expense.spending_count"],
    ],
    formulas: [
      {
        id: "avg-expense-size",
        label: "Average spend per expense",
        shortLabel: "Spend / expense",
        expression: formula(
          ratio(ref("net", "Net spend"), ref("count", "Expenses"), "unit"),
        ),
      },
    ],
  }),
  starter({
    id: "money-net-by-category",
    title: "Net spending by category",
    description: "Monthly top categories with Other and unresolved gaps.",
    domain: "finance",
    featured: true,
    layout: "breakdown",
    series: [["net", "expense.spending_net", "spendingCategory", 7]],
  }),
  starter({
    id: "money-top-vendors",
    title: "Top vendors",
    description: "Net spending grouped by top vendors over time.",
    domain: "finance",
    defaultDays: 180,
    layout: "breakdown",
    series: [["net", "expense.spending_net", "vendor", 8]],
  }),
  starter({
    id: "money-ytd-vs-prior",
    title: "Cumulative spend vs prior year",
    description:
      "Running net spending compared against the prior elapsed year.",
    domain: "finance",
    compare: "prior_year",
    series: [["cum", "expense.spending_cumulative"]],
  }),
  starter({
    id: "money-project-share",
    title: "Project share of spend",
    description: "Net spending broken down by household project.",
    domain: "finance",
    layout: "breakdown",
    series: [["net", "expense.spending_net", "project", 7]],
  }),
  starter({
    id: "money-category-change",
    title: "Category contribution to change",
    description:
      "Monthly net spending by root category compared against the prior period.",
    domain: "finance",
    defaultDays: 180,
    layout: "breakdown",
    compare: "previous_period",
    series: [["net", "expense.spending_net", "spendingCategory", 7]],
  }),
  starter({
    id: "money-regular-vs-irregular",
    title: "Regular vs irregular spending",
    description:
      "Split net spending between recurring baseline obligations and irregular outlays.",
    domain: "finance",
    availability: "needs_base_measure",
    unavailableReason:
      "Regular vs irregular classification is computed in the Cash Flow forecast model and is not a PlotGroupBy dimension on expense.spending_net.",
    nextAction:
      "Expose a recurring/irregular grouping dimension or paired base measures in the expense plot source.",
    layout: "breakdown",
    series: [["net", "expense.spending_net"]],
  }),

  // ── Health ────────────────────────────────────────────────────────────────
  starter({
    id: "health-weight-7d-change",
    title: "7-day weight change",
    description: "Seven-day absolute delta in modeled trend weight (lb).",
    domain: "health",
    featured: true,
    defaultDays: 90,
    series: [["trend", "coaching.trend_weight"]],
    formulas: [
      {
        id: "weight-7d-change",
        label: "7-day weight change",
        shortLabel: "7d Δ wt",
        expression: formula(change(ref("trend", "Trend weight"), 7)),
      },
    ],
  }),
  starter({
    id: "health-scale-vs-modeled",
    title: "Scale vs modeled weight delta",
    description:
      "Daily difference between measured scale weight and trend weight.",
    domain: "health",
    featured: true,
    series: [
      ["scale", "coaching.scale_weight"],
      ["trend", "coaching.trend_weight"],
    ],
    formulas: [
      {
        id: "scale-minus-trend",
        label: "Scale − modeled weight",
        shortLabel: "Scale − trend",
        expression: formula(
          sub(ref("scale", "Scale weight"), ref("trend", "Trend weight")),
        ),
      },
    ],
  }),
  starter({
    id: "health-rem-share",
    title: "REM ÷ total asleep",
    description:
      "Share of total asleep hours spent in REM sleep (ratio of sums).",
    domain: "health",
    featured: true,
    series: [
      ["stages", "health.sleep_stages", "sleepStage"],
      ["asleep", "health.sleep_duration"],
    ],
    formulas: [
      {
        id: "rem-share",
        label: "REM share of asleep",
        shortLabel: "REM %",
        semanticTone: "sleep_rem",
        expression: formula(
          ratio(
            ref("stages", "REM sleep", "asleepREM"),
            ref("asleep", "Total asleep"),
            "percent",
          ),
        ),
      },
    ],
  }),
  starter({
    id: "health-steps-vs-energy",
    title: "Steps vs active energy",
    description: "Daily movement across synchronized dual lanes.",
    domain: "health",
    layout: "lanes",
    series: [
      ["steps", "health.steps"],
      ["energy", "health.active_energy"],
    ],
  }),
  starter({
    id: "health-rhr-vs-hrv",
    title: "Resting heart rate vs HRV",
    description: "Daily recovery signals on synchronized lanes.",
    domain: "health",
    defaultDays: 90,
    layout: "lanes",
    series: [
      ["rhr", "health.resting_hr"],
      ["hrv", "health.hrv"],
    ],
  }),
  starter({
    id: "health-sleep-vs-weight",
    title: "Sleep vs morning weight",
    description:
      "Total asleep hours aligned by wake date alongside measured morning scale weight.",
    domain: "health",
    layout: "lanes",
    series: [
      ["sleep", "health.sleep_duration"],
      ["scale", "coaching.scale_weight"],
    ],
  }),
  starter({
    id: "health-sleep-consistency",
    title: "Sleep consistency",
    description:
      "Night-to-night variability in sleep timing and duration over rolling windows.",
    domain: "health",
    availability: "needs_base_measure",
    unavailableReason:
      "Sleep start/end clock times and rolling standard deviation are not yet exposed as base measures or formula operators.",
    nextAction:
      "Add bedtime/wake-time or sleep-consistency measures from HealthKit sleep intervals.",
    series: [["sleep", "health.sleep_duration"]],
  }),

  // ── Coaching ──────────────────────────────────────────────────────────────
  starter({
    id: "coaching-energy-balance-7d",
    title: "7-day energy balance",
    description:
      "Trailing 7-day average of daily calorie intake minus adaptive expenditure.",
    domain: "coaching",
    featured: true,
    series: [
      ["intake", "coaching.intake"],
      ["expenditure", "coaching.expenditure"],
    ],
    formulas: [
      {
        id: "energy-balance-7d",
        label: "7-day energy balance",
        shortLabel: "7d kcal bal",
        expression: formula(
          rollingMean(
            sub(
              ref("intake", "Calories in"),
              ref("expenditure", "Expenditure"),
            ),
            7,
          ),
        ),
      },
    ],
  }),
  starter({
    id: "coaching-intake-vs-expenditure",
    title: "Intake vs expenditure",
    description: "Daily logged calories overlaid against adaptive expenditure.",
    domain: "coaching",
    featured: true,
    series: [
      ["expenditure", "coaching.expenditure"],
      ["intake", "coaching.intake"],
    ],
  }),
  starter({
    id: "coaching-protein-rolling-7d",
    title: "7-day protein average",
    description: "Trailing 7-day average daily logged protein (grams).",
    domain: "coaching",
    series: [["protein", "coaching.protein"]],
    formulas: [
      {
        id: "protein-7d",
        label: "7-day protein average",
        shortLabel: "7d protein",
        expression: formula(rollingMean(ref("protein", "Protein"), 7)),
      },
    ],
  }),
  starter({
    id: "coaching-logged-day-coverage",
    title: "Logged-day coverage",
    description: "Share of days with complete or fasting food logs.",
    domain: "coaching",
    availability: "needs_base_measure",
    unavailableReason:
      "Requires a dedicated logged-day count measure from the coaching provider.",
    nextAction:
      "Add coaching.logged_days base measure before enabling this starter.",
    defaultDays: 90,
    granularity: "week",
    series: [["intake", "coaching.intake"]],
  }),
  starter({
    id: "coaching-weekday-vs-weekend",
    title: "Weekday vs weekend intake",
    description:
      "Compare logged daily calorie intake on weekdays against weekends.",
    domain: "coaching",
    availability: "needs_base_measure",
    unavailableReason:
      "coaching.intake does not support a day-of-week or weekday/weekend grouping dimension.",
    nextAction:
      "Add weekday/weekend grouping or separate weekday and weekend intake measures to the coaching plot source.",
    defaultDays: 90,
    granularity: "week",
    series: [["intake", "coaching.intake"]],
  }),

  // ── Home (Kitchen / Household / Garden) ───────────────────────────────────
  starter({
    id: "home-tasks-vs-prior",
    title: "Task completions vs prior period",
    description:
      "Weekly completed household tasks compared to the prior period.",
    domain: "household",
    featured: true,
    defaultDays: 180,
    granularity: "week",
    compare: "previous_period",
    series: [["tasks", "task.completed"]],
  }),
  starter({
    id: "home-shipments-vs-spending",
    title: "Shipment count vs spending",
    description: "Monthly incoming deliveries alongside net spending.",
    domain: "household",
    layout: "lanes",
    series: [
      ["shipments", "shipment.count"],
      ["spend", "expense.spending_net"],
    ],
  }),
  starter({
    id: "home-meals-rolling-4w",
    title: "4-week meal cadence",
    description: "Trailing 4-week rolling average of recorded meals.",
    domain: "kitchen",
    featured: true,
    defaultDays: 180,
    granularity: "week",
    series: [["meals", "meal.count"]],
    formulas: [
      {
        id: "meals-4w-avg",
        label: "4-week meal average",
        shortLabel: "4w meals",
        expression: formula(rollingMean(ref("meals", "Meals"), 4)),
      },
    ],
  }),
  starter({
    id: "home-planned-vs-logged-meals",
    title: "Planned vs logged meals",
    description: "Compare planned meal slots against actually logged meals.",
    domain: "kitchen",
    availability: "blocked_evidence",
    unavailableReason:
      "Current meal.count measure does not separate planned slots from logged eating events.",
    nextAction:
      "Expose meal status breakdown or separate planned/logged measures first.",
    defaultDays: 90,
    granularity: "week",
    series: [["meals", "meal.count"]],
  }),
  starter({
    id: "home-garden-cadence",
    title: "Garden log cadence",
    description: "Monthly garden entries and harvest logs.",
    domain: "garden",
    featured: true,
    series: [["entries", "gardenEntry.count"]],
  }),
  starter({
    id: "home-harvest-activity",
    title: "Harvest activity",
    description: "Garden harvest entries tracked over the growing season.",
    domain: "garden",
    availability: "needs_base_measure",
    unavailableReason:
      "gardenEntry.count aggregates all observations without exposing a harvest-only filter or entry-kind dimension.",
    nextAction:
      "Declare an entry-kind dimension/filter on gardenEntry.count or add a gardenEntry.harvests measure.",
    series: [["entries", "gardenEntry.count"]],
  }),

  // ── System ────────────────────────────────────────────────────────────────
  starter({
    id: "system-ai-cost-by-feature",
    title: "AI cost by feature",
    description: "Daily charged AI spend stacked by feature.",
    domain: "system",
    featured: true,
    layout: "breakdown",
    series: [["cost", "ai.charged_cost", "aiFeature", 7]],
  }),
  starter({
    id: "system-ai-cost-per-call",
    title: "AI cost per call",
    description:
      "Charged AI USD divided by AI call count over matching populations (ratio of sums).",
    domain: "system",
    featured: true,
    series: [
      ["cost", "ai.charged_cost"],
      ["calls", "ai.calls_count"],
    ],
    formulas: [
      {
        id: "ai-cost-per-call",
        label: "AI cost per call",
        shortLabel: "$ / call",
        expression: formula(
          ratio(
            ref("cost", "AI charged cost"),
            ref("calls", "AI calls"),
            "unit",
          ),
        ),
      },
    ],
  }),
  starter({
    id: "system-ai-discount-rate",
    title: "AI effective discount vs list",
    description:
      "Percentage savings of charged AI cost relative to standard list price.",
    domain: "system",
    series: [
      ["standard", "ai.standard_cost"],
      ["charged", "ai.charged_cost"],
    ],
    formulas: [
      {
        id: "ai-discount-rate",
        label: "AI discount vs list",
        shortLabel: "Discount %",
        semanticTone: "positive",
        expression: formula(
          ratio(
            sub(
              ref("standard", "AI list cost"),
              ref("charged", "AI charged cost"),
            ),
            ref("standard", "AI list cost"),
            "percent",
          ),
        ),
      },
    ],
  }),
  starter({
    id: "system-run-activity",
    title: "Run activity by status",
    description:
      "Daily background runs broken down by status compared against the prior period.",
    domain: "system",
    layout: "breakdown",
    compare: "previous_period",
    series: [["runs", "run.count", "status", 6]],
  }),
  starter({
    id: "system-run-error-share",
    title: "Run error share",
    description: "Share of background runs ending in error.",
    domain: "system",
    availability: "needs_base_measure",
    unavailableReason:
      "Requires explicit failed-run vs total-run slice alignment on run.count.",
    nextAction:
      "Wire run outcome breakdown slice refs once run.count emits explicit outcome keys.",
    series: [["runs", "run.count", "status"]],
  }),
  starter({
    id: "system-ai-cost-per-completed-run",
    title: "AI cost per completed run",
    description:
      "Charged AI spend per completed background run where populations match.",
    domain: "system",
    availability: "blocked_evidence",
    unavailableReason:
      "ai.charged_cost includes interactive non-run calls while run.count includes runs without AI calls; populations do not match.",
    nextAction:
      "Add run-attributed AI cost and AI-enabled completed run base measures; use AI cost per call in the meantime.",
    series: [
      ["cost", "ai.charged_cost"],
      ["runs", "run.count"],
    ],
  }),
];

/** Runnable starters only (master spec: ship only valid recipes). */
export const SHIPPED_PLOT_STARTERS: readonly PlotFormulaStarter[] =
  PLOT_FORMULA_STARTERS.filter((s) => s.availability === "available");

export const PLOT_FORMULA_STARTER_BY_ID: ReadonlyMap<
  string,
  PlotFormulaStarter
> = new Map(PLOT_FORMULA_STARTERS.map((s) => [s.id, s]));

/** Filter starters by domain and/or search query, respecting health authorization. */
export function filterPlotStarters(params: {
  domain?: PlotDomain | "all";
  query?: string;
  healthAuthorized?: boolean;
}): PlotFormulaStarter[] {
  const q = params.query?.trim().toLowerCase() ?? "";

  return SHIPPED_PLOT_STARTERS.filter((starter) => {
    if (params.healthAuthorized === false && starter.requiresHealthAccess) {
      return false;
    }
    if (
      params.domain &&
      params.domain !== "all" &&
      starter.domain !== params.domain
    ) {
      return false;
    }
    if (q.length > 0) {
      const haystack =
        `${starter.title} ${starter.description} ${starter.domain} ${starter.id}`.toLowerCase();
      return haystack.includes(q);
    }
    return true;
  });
}

// ── Versioned URL serialization ─────────────────────────────────────────────

const formulaUrlPayloadSchema = z.object({
  v: z.literal(PLOT_FORMULA_URL_VERSION),
  formulas: z.array(plotFormulaRequestSchema).max(PLOT_FORMULA_MAX_FORMULAS),
});

interface StarterUrlState {
  readonly starterId?: string;
  readonly preset?: string;
  readonly from?: string;
  readonly to?: string;
  readonly granularity?: PlotGranularity;
  readonly compare?: PlotCompareMode;
  readonly layout?: PlotLayoutMode;
  readonly series?: readonly PlotStarterSeriesSpec[];
  readonly formulas?: readonly PlotFormulaRequest[];
}

interface StarterUrlSearchParams {
  readonly starter?: string;
  readonly preset?: string;
  readonly from?: string;
  readonly to?: string;
  readonly granularity?: PlotGranularity;
  readonly compare?: PlotCompareMode;
  readonly layout?: PlotLayoutMode;
  readonly series?: string;
  readonly formula?: string;
  readonly fv?: string;
}

interface EncodedStarterUrlResult {
  readonly params: StarterUrlSearchParams;
  readonly length: number;
  readonly exceedsRecommendedLength: boolean;
}

function canonicalizeForEquality(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(canonicalizeForEquality);
  }
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort()) {
      const entry = record[key];
      if (entry === undefined || entry === null) continue;
      sorted[key] = canonicalizeForEquality(entry);
    }
    return sorted;
  }
  return value;
}

function stableJsonEqual(a: unknown, b: unknown): boolean {
  return (
    JSON.stringify(canonicalizeForEquality(a)) ===
    JSON.stringify(canonicalizeForEquality(b))
  );
}

/**
 * Encode starter or custom formula state into versioned, backward-compatible URL params.
 *
 * - For a known starter, encodes ONLY overrides relative to the starter definition.
 * - For custom work (or an edited copy with no starterId), encodes self-contained
 *   `series` and versioned `formula` JSON.
 * - Excludes record payloads, credentials, and unknown fields.
 */
export function encodeStarterUrlState(
  state: StarterUrlState,
  starters: ReadonlyMap<
    string,
    PlotFormulaStarter
  > = PLOT_FORMULA_STARTER_BY_ID,
): EncodedStarterUrlResult {
  const baseStarter = state.starterId
    ? starters.get(state.starterId)
    : undefined;

  const seriesToEncode =
    state.series && state.series.length > 0
      ? !baseStarter || !stableJsonEqual(state.series, baseStarter.series)
        ? state.series.map((s) => ({
            ...(s.seriesKey ? { seriesKey: s.seriesKey } : {}),
            metric: s.metric,
            ...(s.groupBy ? { groupBy: s.groupBy } : {}),
            ...(s.topN !== undefined ? { topN: s.topN } : {}),
          }))
        : undefined
      : undefined;

  // An empty override clears the starter's formulas. Omission inherits them.
  const formulasToEncode =
    state.formulas !== undefined &&
    (baseStarter
      ? !stableJsonEqual(state.formulas, baseStarter.formulas)
      : state.formulas.length > 0)
      ? state.formulas
      : undefined;

  const formulaJson = formulasToEncode
    ? JSON.stringify({
        v: PLOT_FORMULA_URL_VERSION,
        formulas: formulasToEncode,
      })
    : undefined;

  const params: StarterUrlSearchParams = {
    starter: baseStarter ? baseStarter.id : undefined,
    preset: !baseStarter ? state.preset : undefined,
    from: state.from,
    to: state.to,
    granularity:
      state.granularity &&
      (!baseStarter || state.granularity !== baseStarter.granularity)
        ? state.granularity
        : undefined,
    compare:
      state.compare &&
      (!baseStarter
        ? state.compare !== "none"
        : state.compare !== baseStarter.compare)
        ? state.compare
        : undefined,
    layout:
      state.layout &&
      (!baseStarter
        ? state.layout !== "auto"
        : state.layout !== baseStarter.layout)
        ? state.layout
        : undefined,
    series: seriesToEncode ? JSON.stringify(seriesToEncode) : undefined,
    formula: formulaJson,
    fv: formulaJson ? String(PLOT_FORMULA_URL_VERSION) : undefined,
  };

  const queryLength = Object.entries(params)
    .filter(([, v]) => v !== undefined)
    .reduce(
      (acc, [k, v]) =>
        acc + k.length + encodeURIComponent(String(v)).length + 2,
      0,
    );

  return {
    params,
    length: queryLength,
    exceedsRecommendedLength: queryLength > PLOT_FORMULA_URL_MAX_LENGTH,
  };
}

interface DecodedStarterUrlResult {
  readonly ok: boolean;
  readonly state: StarterUrlState;
  readonly warnings: readonly string[];
  readonly repairHint: string | null;
}

/**
 * Decode versioned starter/formula URL params while preserving legacy `?preset=`
 * and `?series=` links. Never throws on malformed or stale links; returns
 * actionable repair hints when a parameter cannot be parsed.
 */
export function decodeStarterUrlState(
  raw: Record<string, string | undefined>,
  starters: ReadonlyMap<
    string,
    PlotFormulaStarter
  > = PLOT_FORMULA_STARTER_BY_ID,
): DecodedStarterUrlResult {
  const warnings: string[] = [];
  let repairHint: string | null = null;
  let ok = true;

  const starterId = raw.starter?.trim() || undefined;
  const baseStarter = starterId ? starters.get(starterId) : undefined;
  if (starterId && !baseStarter) {
    ok = false;
    warnings.push(`Unknown starter "${starterId}".`);
    repairHint =
      "This link references a retired or unknown starter. Pick a current starter from the library.";
  }

  const parsedGranularity = raw.granularity
    ? plotGranularitySchema.safeParse(raw.granularity)
    : null;
  if (parsedGranularity && !parsedGranularity.success) {
    warnings.push(`Ignored invalid granularity "${raw.granularity}".`);
  }

  const parsedCompare = raw.compare
    ? plotCompareModeSchema.safeParse(raw.compare)
    : null;
  if (parsedCompare && !parsedCompare.success) {
    warnings.push(`Ignored invalid compare mode "${raw.compare}".`);
  }

  const parsedLayout = raw.layout
    ? plotLayoutModeSchema.safeParse(raw.layout)
    : null;
  if (parsedLayout && !parsedLayout.success) {
    warnings.push(`Ignored invalid layout "${raw.layout}".`);
  }

  let series: readonly PlotStarterSeriesSpec[] | undefined =
    baseStarter?.series;
  if (raw.series) {
    try {
      const parsed = plotFormulaStarterSchema.shape.series.safeParse(
        JSON.parse(raw.series),
      );
      if (parsed.success) {
        series = parsed.data;
      } else {
        ok = false;
        warnings.push("Ignored invalid series parameter.");
        repairHint ??=
          "The series list in this link could not be read; reset to the default starter.";
      }
    } catch {
      ok = false;
      warnings.push("Malformed JSON in series parameter.");
      repairHint ??=
        "The link appears truncated or corrupted. Copy a fresh link from Explore.";
    }
  }

  let formulas: readonly PlotFormulaRequest[] | undefined =
    baseStarter?.formulas;
  if (raw.formula) {
    if (raw.fv && raw.fv !== String(PLOT_FORMULA_URL_VERSION)) {
      ok = false;
      warnings.push(`Unsupported formula URL version "${raw.fv}".`);
      repairHint ??=
        "This link uses an unsupported formula version; recreate the calculation in the editor.";
    } else {
      try {
        const json = JSON.parse(raw.formula);
        const parsed = formulaUrlPayloadSchema.safeParse(json);
        if (parsed.success) {
          formulas = parsed.data.formulas;
        } else {
          const firstIssue = parsed.error.issues[0];
          ok = false;
          warnings.push(
            `Invalid formula in link: ${firstIssue?.message ?? "schema mismatch"}.`,
          );
          repairHint ??=
            "The formula in this link failed validation; open the formula editor to repair or reset it.";
        }
      } catch {
        ok = false;
        warnings.push("Malformed JSON in formula parameter.");
        repairHint ??=
          "The formula link appears truncated. Copy a shorter link or start from a starter.";
      }
    }
  }

  return {
    ok,
    state: {
      starterId: baseStarter?.id,
      preset: !baseStarter ? raw.preset : undefined,
      from: raw.from,
      to: raw.to,
      granularity: parsedGranularity?.success
        ? parsedGranularity.data
        : baseStarter?.granularity,
      compare: parsedCompare?.success
        ? parsedCompare.data
        : baseStarter?.compare,
      layout: parsedLayout?.success ? parsedLayout.data : baseStarter?.layout,
      series,
      formulas,
    },
    warnings,
    repairHint,
  };
}

/** Validate that every `"available"` starter references only known metric IDs. */
export function validateStartersAgainstMetrics(
  starters: readonly PlotFormulaStarter[],
  knownMetricIds: ReadonlySet<string>,
  knownGroupBysByMetric?: ReadonlyMap<string, readonly PlotGroupBy[]>,
): Array<{ starterId: string; error: string }> {
  const errors: Array<{ starterId: string; error: string }> = [];
  const seenIds = new Set<string>();

  for (const starter of starters) {
    if (seenIds.has(starter.id)) {
      errors.push({
        starterId: starter.id,
        error: `Duplicate starter ID "${starter.id}".`,
      });
    }
    seenIds.add(starter.id);

    const parsed = plotFormulaStarterSchema.safeParse(starter);
    if (!parsed.success) {
      errors.push({
        starterId: starter.id,
        error: parsed.error.issues[0]?.message ?? "Starter schema error.",
      });
      continue;
    }

    if (starter.availability !== "available") {
      if (!starter.unavailableReason || !starter.nextAction) {
        errors.push({
          starterId: starter.id,
          error:
            "Non-available starter must explain unavailableReason and nextAction.",
        });
      }
      continue;
    }

    for (const req of starter.series) {
      if (!knownMetricIds.has(req.metric)) {
        errors.push({
          starterId: starter.id,
          error: `Unknown metric "${req.metric}".`,
        });
      }
      if (req.groupBy && knownGroupBysByMetric) {
        const supported = knownGroupBysByMetric.get(req.metric);
        if (supported && !supported.includes(req.groupBy)) {
          errors.push({
            starterId: starter.id,
            error: `Metric "${req.metric}" does not support groupBy "${req.groupBy}".`,
          });
        }
      }
    }
  }

  return errors;
}
