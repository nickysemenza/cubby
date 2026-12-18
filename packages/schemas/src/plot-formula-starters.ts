import { z } from "zod";

import {
  PLOT_FORMULA_MAX_FORMULAS,
  plotFormulaRequestSchema,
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

export const plotStarterAvailabilitySchema = z.enum([
  "available",
  "needs_base_measure",
  "blocked_evidence",
]);
export type PlotStarterAvailability = z.infer<
  typeof plotStarterAvailabilitySchema
>;

/** Minimal typed series request spec stored inside starter definitions and URLs. */
export const plotStarterSeriesSpecSchema = z.object({
  seriesKey: z.string().min(1).max(64).optional(),
  metric: z.string().min(1).max(128),
  groupBy: plotGroupBySchema.nullish(),
  topN: z.number().int().min(1).max(20).optional(),
});
export type PlotStarterSeriesSpec = z.infer<typeof plotStarterSeriesSpecSchema>;

export const plotFormulaStarterSchema = z.object({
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

/**
 * Canonical starter recipe catalog across all six families in master spec section 4.
 * Non-available recipes are classified with explicit reasons and next actions;
 * use `SHIPPED_PLOT_STARTERS` for user-facing runnable starters.
 */
export const PLOT_FORMULA_STARTERS: readonly PlotFormulaStarter[] = [
  // ── Shipping ──────────────────────────────────────────────────────────────
  {
    id: "shipping-transit-spread",
    title: "Transit p90 − p50 spread",
    description:
      "Tail latency spread in hours between p90 and median verified carrier transit.",
    domain: "shipments",
    featured: true,
    availability: "available",
    defaultDays: 365,
    granularity: "month",
    layout: "overlay",
    compare: "none",
    requiresHealthAccess: false,
    series: [
      { seriesKey: "p90", metric: "shipment.transit_p90_hours" },
      { seriesKey: "p50", metric: "shipment.transit_p50_hours" },
    ],
    formulas: [
      {
        id: "transit-spread",
        label: "Transit p90 − p50 spread",
        shortLabel: "p90 − p50",
        description: "Tail spread above median verified carrier transit.",
        expression: {
          nodes: [
            { op: "ref", requestId: "p90", label: "Transit p90" },
            { op: "ref", requestId: "p50", label: "Transit p50" },
            { op: "sub", left: 0, right: 1 },
          ],
          root: 2,
        },
      },
    ],
  },
  {
    id: "shipping-carrier-volume",
    title: "Carrier volume & share",
    description: "Monthly incoming shipments grouped by carrier.",
    domain: "shipments",
    featured: true,
    availability: "available",
    defaultDays: 365,
    granularity: "month",
    layout: "breakdown",
    compare: "none",
    requiresHealthAccess: false,
    series: [
      {
        seriesKey: "shipments",
        metric: "shipment.count",
        groupBy: "carrier",
        topN: 7,
      },
    ],
    formulas: [],
  },
  {
    id: "shipping-status-mix",
    title: "Shipment status mix",
    description: "Monthly shipment volume broken down by delivery status.",
    domain: "shipments",
    featured: false,
    availability: "available",
    defaultDays: 180,
    granularity: "month",
    layout: "breakdown",
    compare: "none",
    requiresHealthAccess: false,
    series: [
      {
        seriesKey: "shipments",
        metric: "shipment.count",
        groupBy: "shipmentStatus",
        topN: 7,
      },
    ],
    formulas: [],
  },
  {
    id: "shipping-verified-transit",
    title: "Verified carrier transit (p50 & p90)",
    description: "Evidence-backed hours from carrier possession to delivery.",
    domain: "shipments",
    featured: false,
    availability: "available",
    defaultDays: 365,
    granularity: "month",
    layout: "lanes",
    compare: "none",
    requiresHealthAccess: false,
    series: [
      {
        seriesKey: "p50",
        metric: "shipment.transit_p50_hours",
        groupBy: "carrier",
        topN: 6,
      },
      {
        seriesKey: "p90",
        metric: "shipment.transit_p90_hours",
        groupBy: "carrier",
        topN: 6,
      },
    ],
    formulas: [],
  },
  {
    id: "shipping-order-to-delivery",
    title: "Order to package delivery",
    description:
      "Median and p90 calendar days from linked purchase date to confirmed delivery.",
    domain: "shipments",
    featured: true,
    availability: "available",
    defaultDays: 365,
    granularity: "month",
    layout: "lanes",
    compare: "none",
    requiresHealthAccess: false,
    series: [
      { seriesKey: "p50", metric: "shipment.order_to_delivery_p50_days" },
      { seriesKey: "p90", metric: "shipment.order_to_delivery_p90_days" },
    ],
    formulas: [],
  },
  {
    id: "shipping-notice-to-delivery",
    title: "Shipping notice to delivery",
    description:
      "Median and p90 calendar days from first qualifying dispatch notice to confirmed delivery.",
    domain: "shipments",
    featured: false,
    availability: "available",
    defaultDays: 365,
    granularity: "month",
    layout: "overlay",
    compare: "none",
    requiresHealthAccess: false,
    series: [
      { seriesKey: "p50", metric: "shipment.notice_to_delivery_p50_days" },
      { seriesKey: "p90", metric: "shipment.notice_to_delivery_p90_days" },
    ],
    formulas: [],
  },
  {
    id: "shipping-order-to-delivery-spread",
    title: "Order-to-delivery p90 − p50 spread",
    description:
      "Tail wait spread in calendar days between p90 and median order-to-delivery.",
    domain: "shipments",
    featured: false,
    availability: "available",
    defaultDays: 365,
    granularity: "month",
    layout: "overlay",
    compare: "none",
    requiresHealthAccess: false,
    series: [
      { seriesKey: "p90", metric: "shipment.order_to_delivery_p90_days" },
      { seriesKey: "p50", metric: "shipment.order_to_delivery_p50_days" },
    ],
    formulas: [
      {
        id: "order-delivery-spread",
        label: "Order-to-delivery p90 − p50 spread",
        shortLabel: "p90 − p50 (d)",
        description: "Tail spread above median order-to-delivery wait in days.",
        expression: {
          nodes: [
            { op: "ref", requestId: "p90", label: "Order wait p90" },
            { op: "ref", requestId: "p50", label: "Order wait p50" },
            { op: "sub", left: 0, right: 1 },
          ],
          root: 2,
        },
      },
    ],
  },
  {
    id: "shipping-unknown-carrier-rate",
    title: "Unknown carrier rate",
    description:
      "Share of incoming shipments with no identified carrier over time.",
    domain: "shipments",
    featured: false,
    availability: "needs_base_measure",
    unavailableReason:
      "Grouped carrier slices omit the unresolved bucket when zero shipments lack a carrier, causing missing_dependency instead of 0%.",
    nextAction:
      "Expose a zero-filled shipment.unknown_carrier_count measure or starter series filters before enabling.",
    defaultDays: 365,
    granularity: "month",
    layout: "overlay",
    compare: "none",
    requiresHealthAccess: false,
    series: [
      { seriesKey: "shipments", metric: "shipment.count", groupBy: "carrier" },
    ],
    formulas: [],
  },
  {
    id: "shipping-verified-coverage",
    title: "Verified carrier coverage",
    description:
      "Share of delivered packages with exact carrier possession and delivery timestamps.",
    domain: "shipments",
    featured: false,
    availability: "needs_base_measure",
    unavailableReason:
      "Per-bucket sampleCounts and eligibleCounts live in series metadata and are not formula-addressable base series.",
    nextAction:
      "Expose shipment.verified_transit_eligible_count and shipment.delivered_count base measures.",
    defaultDays: 365,
    granularity: "month",
    layout: "overlay",
    compare: "none",
    requiresHealthAccess: false,
    series: [{ seriesKey: "p50", metric: "shipment.transit_p50_hours" }],
    formulas: [],
  },

  // ── Money ─────────────────────────────────────────────────────────────────
  {
    id: "money-refund-rate",
    title: "Refund rate (|credits| ÷ gross)",
    description:
      "Share of gross spending offset by credits and refunds (ratio of sums).",
    domain: "finance",
    featured: true,
    availability: "available",
    defaultDays: 365,
    granularity: "month",
    layout: "overlay",
    compare: "none",
    requiresHealthAccess: false,
    series: [
      { seriesKey: "credits", metric: "expense.spending_credits" },
      { seriesKey: "gross", metric: "expense.spending_gross" },
    ],
    formulas: [
      {
        id: "refund-rate",
        label: "Refund rate",
        shortLabel: "Refund %",
        description: "Absolute credits divided by gross spend.",
        semanticTone: "positive",
        expression: {
          nodes: [
            { op: "ref", requestId: "credits", label: "Credits" },
            { op: "abs", input: 0 },
            { op: "ref", requestId: "gross", label: "Gross spend" },
            {
              op: "ratio",
              numerator: 1,
              denominator: 2,
              mode: "ratio_of_sums",
              scale: "percent",
            },
          ],
          root: 3,
        },
      },
    ],
  },
  {
    id: "money-daily-pace-28d",
    title: "28-day daily spending pace",
    description:
      "Trailing 28-day rolling mean of daily net spending with current-day requirement.",
    domain: "finance",
    featured: true,
    availability: "available",
    defaultDays: 180,
    granularity: "day",
    layout: "overlay",
    compare: "none",
    requiresHealthAccess: false,
    series: [{ seriesKey: "net", metric: "expense.spending_net" }],
    formulas: [
      {
        id: "daily-pace-28d",
        label: "28-day daily pace",
        shortLabel: "28d pace",
        description: "Trailing 28-day average daily net spend.",
        expression: {
          nodes: [
            { op: "ref", requestId: "net", label: "Net spend" },
            {
              op: "rolling_mean",
              input: 0,
              window: 28,
              requireCurrent: true,
              minCoverage: 0.5,
            },
          ],
          root: 1,
        },
      },
    ],
  },
  {
    id: "money-avg-expense-size",
    title: "Average spend per expense",
    description:
      "Net spending divided by distinct expense count (ratio of sums).",
    domain: "finance",
    featured: false,
    availability: "available",
    defaultDays: 365,
    granularity: "month",
    layout: "overlay",
    compare: "none",
    requiresHealthAccess: false,
    series: [
      { seriesKey: "net", metric: "expense.spending_net" },
      { seriesKey: "count", metric: "expense.spending_count" },
    ],
    formulas: [
      {
        id: "avg-expense-size",
        label: "Average spend per expense",
        shortLabel: "Spend / expense",
        expression: {
          nodes: [
            { op: "ref", requestId: "net", label: "Net spend" },
            { op: "ref", requestId: "count", label: "Expenses" },
            {
              op: "ratio",
              numerator: 0,
              denominator: 1,
              mode: "ratio_of_sums",
              scale: "unit",
            },
          ],
          root: 2,
        },
      },
    ],
  },
  {
    id: "money-net-by-category",
    title: "Net spending by category",
    description: "Monthly top categories with Other and unresolved gaps.",
    domain: "finance",
    featured: true,
    availability: "available",
    defaultDays: 365,
    granularity: "month",
    layout: "breakdown",
    compare: "none",
    requiresHealthAccess: false,
    series: [
      {
        seriesKey: "net",
        metric: "expense.spending_net",
        groupBy: "spendingCategory",
        topN: 7,
      },
    ],
    formulas: [],
  },
  {
    id: "money-top-vendors",
    title: "Top vendors",
    description: "Net spending grouped by top vendors over time.",
    domain: "finance",
    featured: false,
    availability: "available",
    defaultDays: 180,
    granularity: "month",
    layout: "breakdown",
    compare: "none",
    requiresHealthAccess: false,
    series: [
      {
        seriesKey: "net",
        metric: "expense.spending_net",
        groupBy: "vendor",
        topN: 8,
      },
    ],
    formulas: [],
  },
  {
    id: "money-ytd-vs-prior",
    title: "Cumulative spend vs prior year",
    description:
      "Running net spending compared against the prior elapsed year.",
    domain: "finance",
    featured: false,
    availability: "available",
    defaultDays: 365,
    granularity: "month",
    layout: "overlay",
    compare: "prior_year",
    requiresHealthAccess: false,
    series: [{ seriesKey: "cum", metric: "expense.spending_cumulative" }],
    formulas: [],
  },
  {
    id: "money-project-share",
    title: "Project share of spend",
    description: "Net spending broken down by household project.",
    domain: "finance",
    featured: false,
    availability: "available",
    defaultDays: 365,
    granularity: "month",
    layout: "breakdown",
    compare: "none",
    requiresHealthAccess: false,
    series: [
      {
        seriesKey: "net",
        metric: "expense.spending_net",
        groupBy: "project",
        topN: 7,
      },
    ],
    formulas: [],
  },
  {
    id: "money-category-change",
    title: "Category contribution to change",
    description:
      "Monthly net spending by root category compared against the prior period.",
    domain: "finance",
    featured: false,
    availability: "available",
    defaultDays: 180,
    granularity: "month",
    layout: "breakdown",
    compare: "previous_period",
    requiresHealthAccess: false,
    series: [
      {
        seriesKey: "net",
        metric: "expense.spending_net",
        groupBy: "spendingCategory",
        topN: 7,
      },
    ],
    formulas: [],
  },
  {
    id: "money-regular-vs-irregular",
    title: "Regular vs irregular spending",
    description:
      "Split net spending between recurring baseline obligations and irregular outlays.",
    domain: "finance",
    featured: false,
    availability: "needs_base_measure",
    unavailableReason:
      "Regular vs irregular classification is computed in the Cash Flow forecast model and is not a PlotGroupBy dimension on expense.spending_net.",
    nextAction:
      "Expose a recurring/irregular grouping dimension or paired base measures in the expense plot source.",
    defaultDays: 365,
    granularity: "month",
    layout: "breakdown",
    compare: "none",
    requiresHealthAccess: false,
    series: [{ seriesKey: "net", metric: "expense.spending_net" }],
    formulas: [],
  },

  // ── Health ────────────────────────────────────────────────────────────────
  {
    id: "health-weight-7d-change",
    title: "7-day weight change",
    description: "Seven-day absolute delta in modeled trend weight (lb).",
    domain: "health",
    featured: true,
    availability: "available",
    defaultDays: 90,
    granularity: "day",
    layout: "overlay",
    compare: "none",
    requiresHealthAccess: true,
    series: [{ seriesKey: "trend", metric: "coaching.trend_weight" }],
    formulas: [
      {
        id: "weight-7d-change",
        label: "7-day weight change",
        shortLabel: "7d Δ wt",
        expression: {
          nodes: [
            { op: "ref", requestId: "trend", label: "Trend weight" },
            { op: "change", input: 0, offset: 7, mode: "absolute" },
          ],
          root: 1,
        },
      },
    ],
  },
  {
    id: "health-scale-vs-modeled",
    title: "Scale vs modeled weight delta",
    description:
      "Daily difference between measured scale weight and trend weight.",
    domain: "health",
    featured: true,
    availability: "available",
    defaultDays: 60,
    granularity: "day",
    layout: "overlay",
    compare: "none",
    requiresHealthAccess: true,
    series: [
      { seriesKey: "scale", metric: "coaching.scale_weight" },
      { seriesKey: "trend", metric: "coaching.trend_weight" },
    ],
    formulas: [
      {
        id: "scale-minus-trend",
        label: "Scale − modeled weight",
        shortLabel: "Scale − trend",
        expression: {
          nodes: [
            { op: "ref", requestId: "scale", label: "Scale weight" },
            { op: "ref", requestId: "trend", label: "Trend weight" },
            { op: "sub", left: 0, right: 1 },
          ],
          root: 2,
        },
      },
    ],
  },
  {
    id: "health-rem-share",
    title: "REM ÷ total asleep",
    description:
      "Share of total asleep hours spent in REM sleep (ratio of sums).",
    domain: "health",
    featured: true,
    availability: "available",
    defaultDays: 60,
    granularity: "day",
    layout: "overlay",
    compare: "none",
    requiresHealthAccess: true,
    series: [
      {
        seriesKey: "stages",
        metric: "health.sleep_stages",
        groupBy: "sleepStage",
      },
      { seriesKey: "asleep", metric: "health.sleep_duration" },
    ],
    formulas: [
      {
        id: "rem-share",
        label: "REM share of asleep",
        shortLabel: "REM %",
        semanticTone: "sleep_rem",
        expression: {
          nodes: [
            {
              op: "ref",
              requestId: "stages",
              breakdownKey: "asleepREM",
              label: "REM sleep",
            },
            { op: "ref", requestId: "asleep", label: "Total asleep" },
            {
              op: "ratio",
              numerator: 0,
              denominator: 1,
              mode: "ratio_of_sums",
              scale: "percent",
            },
          ],
          root: 2,
        },
      },
    ],
  },
  {
    id: "health-steps-vs-energy",
    title: "Steps vs active energy",
    description: "Daily movement across synchronized dual lanes.",
    domain: "health",
    featured: false,
    availability: "available",
    defaultDays: 60,
    granularity: "day",
    layout: "lanes",
    compare: "none",
    requiresHealthAccess: true,
    series: [
      { seriesKey: "steps", metric: "health.steps" },
      { seriesKey: "energy", metric: "health.active_energy" },
    ],
    formulas: [],
  },
  {
    id: "health-rhr-vs-hrv",
    title: "Resting heart rate vs HRV",
    description: "Daily recovery signals on synchronized lanes.",
    domain: "health",
    featured: false,
    availability: "available",
    defaultDays: 90,
    granularity: "day",
    layout: "lanes",
    compare: "none",
    requiresHealthAccess: true,
    series: [
      { seriesKey: "rhr", metric: "health.resting_hr" },
      { seriesKey: "hrv", metric: "health.hrv" },
    ],
    formulas: [],
  },
  {
    id: "health-sleep-vs-weight",
    title: "Sleep vs morning weight",
    description:
      "Total asleep hours aligned by wake date alongside measured morning scale weight.",
    domain: "health",
    featured: false,
    availability: "available",
    defaultDays: 60,
    granularity: "day",
    layout: "lanes",
    compare: "none",
    requiresHealthAccess: true,
    series: [
      { seriesKey: "sleep", metric: "health.sleep_duration" },
      { seriesKey: "scale", metric: "coaching.scale_weight" },
    ],
    formulas: [],
  },
  {
    id: "health-sleep-consistency",
    title: "Sleep consistency",
    description:
      "Night-to-night variability in sleep timing and duration over rolling windows.",
    domain: "health",
    featured: false,
    availability: "needs_base_measure",
    unavailableReason:
      "Sleep start/end clock times and rolling standard deviation are not yet exposed as base measures or formula operators.",
    nextAction:
      "Add bedtime/wake-time or sleep-consistency measures from HealthKit sleep intervals.",
    defaultDays: 60,
    granularity: "day",
    layout: "overlay",
    compare: "none",
    requiresHealthAccess: true,
    series: [{ seriesKey: "sleep", metric: "health.sleep_duration" }],
    formulas: [],
  },

  // ── Coaching ──────────────────────────────────────────────────────────────
  {
    id: "coaching-energy-balance-7d",
    title: "7-day energy balance",
    description:
      "Trailing 7-day average of daily calorie intake minus adaptive expenditure.",
    domain: "coaching",
    featured: true,
    availability: "available",
    defaultDays: 60,
    granularity: "day",
    layout: "overlay",
    compare: "none",
    requiresHealthAccess: true,
    series: [
      { seriesKey: "intake", metric: "coaching.intake" },
      { seriesKey: "expenditure", metric: "coaching.expenditure" },
    ],
    formulas: [
      {
        id: "energy-balance-7d",
        label: "7-day energy balance",
        shortLabel: "7d kcal bal",
        expression: {
          nodes: [
            { op: "ref", requestId: "intake", label: "Calories in" },
            { op: "ref", requestId: "expenditure", label: "Expenditure" },
            { op: "sub", left: 0, right: 1 },
            {
              op: "rolling_mean",
              input: 2,
              window: 7,
              requireCurrent: true,
              minCoverage: 0.5,
            },
          ],
          root: 3,
        },
      },
    ],
  },
  {
    id: "coaching-intake-vs-expenditure",
    title: "Intake vs expenditure",
    description: "Daily logged calories overlaid against adaptive expenditure.",
    domain: "coaching",
    featured: true,
    availability: "available",
    defaultDays: 60,
    granularity: "day",
    layout: "overlay",
    compare: "none",
    requiresHealthAccess: true,
    series: [
      { seriesKey: "expenditure", metric: "coaching.expenditure" },
      { seriesKey: "intake", metric: "coaching.intake" },
    ],
    formulas: [],
  },
  {
    id: "coaching-protein-rolling-7d",
    title: "7-day protein average",
    description: "Trailing 7-day average daily logged protein (grams).",
    domain: "coaching",
    featured: false,
    availability: "available",
    defaultDays: 60,
    granularity: "day",
    layout: "overlay",
    compare: "none",
    requiresHealthAccess: true,
    series: [{ seriesKey: "protein", metric: "coaching.protein" }],
    formulas: [
      {
        id: "protein-7d",
        label: "7-day protein average",
        shortLabel: "7d protein",
        expression: {
          nodes: [
            { op: "ref", requestId: "protein", label: "Protein" },
            {
              op: "rolling_mean",
              input: 0,
              window: 7,
              requireCurrent: true,
              minCoverage: 0.5,
            },
          ],
          root: 1,
        },
      },
    ],
  },
  {
    id: "coaching-logged-day-coverage",
    title: "Logged-day coverage",
    description: "Share of days with complete or fasting food logs.",
    domain: "coaching",
    featured: false,
    availability: "needs_base_measure",
    unavailableReason:
      "Requires a dedicated logged-day count measure from the coaching provider.",
    nextAction:
      "Add coaching.logged_days base measure before enabling this starter.",
    defaultDays: 90,
    granularity: "week",
    layout: "overlay",
    compare: "none",
    requiresHealthAccess: true,
    series: [{ seriesKey: "intake", metric: "coaching.intake" }],
    formulas: [],
  },
  {
    id: "coaching-weekday-vs-weekend",
    title: "Weekday vs weekend intake",
    description:
      "Compare logged daily calorie intake on weekdays against weekends.",
    domain: "coaching",
    featured: false,
    availability: "needs_base_measure",
    unavailableReason:
      "coaching.intake does not support a day-of-week or weekday/weekend grouping dimension.",
    nextAction:
      "Add weekday/weekend grouping or separate weekday and weekend intake measures to the coaching plot source.",
    defaultDays: 90,
    granularity: "week",
    layout: "overlay",
    compare: "none",
    requiresHealthAccess: true,
    series: [{ seriesKey: "intake", metric: "coaching.intake" }],
    formulas: [],
  },

  // ── Home (Kitchen / Household / Garden) ───────────────────────────────────
  {
    id: "home-tasks-vs-prior",
    title: "Task completions vs prior period",
    description:
      "Weekly completed household tasks compared to the prior period.",
    domain: "household",
    featured: true,
    availability: "available",
    defaultDays: 180,
    granularity: "week",
    layout: "overlay",
    compare: "previous_period",
    requiresHealthAccess: false,
    series: [{ seriesKey: "tasks", metric: "task.completed" }],
    formulas: [],
  },
  {
    id: "home-shipments-vs-spending",
    title: "Shipment count vs spending",
    description: "Monthly incoming deliveries alongside net spending.",
    domain: "household",
    featured: false,
    availability: "available",
    defaultDays: 365,
    granularity: "month",
    layout: "lanes",
    compare: "none",
    requiresHealthAccess: false,
    series: [
      { seriesKey: "shipments", metric: "shipment.count" },
      { seriesKey: "spend", metric: "expense.spending_net" },
    ],
    formulas: [],
  },
  {
    id: "home-meals-rolling-4w",
    title: "4-week meal cadence",
    description: "Trailing 4-week rolling average of recorded meals.",
    domain: "kitchen",
    featured: true,
    availability: "available",
    defaultDays: 180,
    granularity: "week",
    layout: "overlay",
    compare: "none",
    requiresHealthAccess: false,
    series: [{ seriesKey: "meals", metric: "meal.count" }],
    formulas: [
      {
        id: "meals-4w-avg",
        label: "4-week meal average",
        shortLabel: "4w meals",
        expression: {
          nodes: [
            { op: "ref", requestId: "meals", label: "Meals" },
            {
              op: "rolling_mean",
              input: 0,
              window: 4,
              requireCurrent: true,
              minCoverage: 0.5,
            },
          ],
          root: 1,
        },
      },
    ],
  },
  {
    id: "home-planned-vs-logged-meals",
    title: "Planned vs logged meals",
    description: "Compare planned meal slots against actually logged meals.",
    domain: "kitchen",
    featured: false,
    availability: "blocked_evidence",
    unavailableReason:
      "Current meal.count measure does not separate planned slots from logged eating events.",
    nextAction:
      "Expose meal status breakdown or separate planned/logged measures first.",
    defaultDays: 90,
    granularity: "week",
    layout: "overlay",
    compare: "none",
    requiresHealthAccess: false,
    series: [{ seriesKey: "meals", metric: "meal.count" }],
    formulas: [],
  },
  {
    id: "home-garden-cadence",
    title: "Garden log cadence",
    description: "Monthly garden entries and harvest logs.",
    domain: "garden",
    featured: true,
    availability: "available",
    defaultDays: 365,
    granularity: "month",
    layout: "overlay",
    compare: "none",
    requiresHealthAccess: false,
    series: [{ seriesKey: "entries", metric: "gardenEntry.count" }],
    formulas: [],
  },
  {
    id: "home-harvest-activity",
    title: "Harvest activity",
    description: "Garden harvest entries tracked over the growing season.",
    domain: "garden",
    featured: false,
    availability: "needs_base_measure",
    unavailableReason:
      "gardenEntry.count aggregates all observations without exposing a harvest-only filter or entry-kind dimension.",
    nextAction:
      "Declare an entry-kind dimension/filter on gardenEntry.count or add a gardenEntry.harvests measure.",
    defaultDays: 365,
    granularity: "month",
    layout: "overlay",
    compare: "none",
    requiresHealthAccess: false,
    series: [{ seriesKey: "entries", metric: "gardenEntry.count" }],
    formulas: [],
  },

  // ── System ────────────────────────────────────────────────────────────────
  {
    id: "system-ai-cost-by-feature",
    title: "AI cost by feature",
    description: "Daily charged AI spend stacked by feature.",
    domain: "system",
    featured: true,
    availability: "available",
    defaultDays: 30,
    granularity: "day",
    layout: "breakdown",
    compare: "none",
    requiresHealthAccess: false,
    series: [
      {
        seriesKey: "cost",
        metric: "ai.charged_cost",
        groupBy: "aiFeature",
        topN: 7,
      },
    ],
    formulas: [],
  },
  {
    id: "system-ai-cost-per-call",
    title: "AI cost per call",
    description:
      "Charged AI USD divided by AI call count over matching populations (ratio of sums).",
    domain: "system",
    featured: true,
    availability: "available",
    defaultDays: 30,
    granularity: "day",
    layout: "overlay",
    compare: "none",
    requiresHealthAccess: false,
    series: [
      { seriesKey: "cost", metric: "ai.charged_cost" },
      { seriesKey: "calls", metric: "ai.calls_count" },
    ],
    formulas: [
      {
        id: "ai-cost-per-call",
        label: "AI cost per call",
        shortLabel: "$ / call",
        expression: {
          nodes: [
            { op: "ref", requestId: "cost", label: "AI charged cost" },
            { op: "ref", requestId: "calls", label: "AI calls" },
            {
              op: "ratio",
              numerator: 0,
              denominator: 1,
              mode: "ratio_of_sums",
              scale: "unit",
            },
          ],
          root: 2,
        },
      },
    ],
  },
  {
    id: "system-ai-discount-rate",
    title: "AI effective discount vs list",
    description:
      "Percentage savings of charged AI cost relative to standard list price.",
    domain: "system",
    featured: false,
    availability: "available",
    defaultDays: 30,
    granularity: "day",
    layout: "overlay",
    compare: "none",
    requiresHealthAccess: false,
    series: [
      { seriesKey: "standard", metric: "ai.standard_cost" },
      { seriesKey: "charged", metric: "ai.charged_cost" },
    ],
    formulas: [
      {
        id: "ai-discount-rate",
        label: "AI discount vs list",
        shortLabel: "Discount %",
        semanticTone: "positive",
        expression: {
          nodes: [
            { op: "ref", requestId: "standard", label: "AI list cost" },
            { op: "ref", requestId: "charged", label: "AI charged cost" },
            { op: "sub", left: 0, right: 1 },
            {
              op: "ratio",
              numerator: 2,
              denominator: 0,
              mode: "ratio_of_sums",
              scale: "percent",
            },
          ],
          root: 3,
        },
      },
    ],
  },
  {
    id: "system-run-activity",
    title: "Run activity by status",
    description:
      "Daily background runs broken down by status compared against the prior period.",
    domain: "system",
    featured: false,
    availability: "available",
    defaultDays: 30,
    granularity: "day",
    layout: "breakdown",
    compare: "previous_period",
    requiresHealthAccess: false,
    series: [
      {
        seriesKey: "runs",
        metric: "run.count",
        groupBy: "status",
        topN: 6,
      },
    ],
    formulas: [],
  },
  {
    id: "system-run-error-share",
    title: "Run error share",
    description: "Share of background runs ending in error.",
    domain: "system",
    featured: false,
    availability: "needs_base_measure",
    unavailableReason:
      "Requires explicit failed-run vs total-run slice alignment on run.count.",
    nextAction:
      "Wire run outcome breakdown slice refs once run.count emits explicit outcome keys.",
    defaultDays: 30,
    granularity: "day",
    layout: "overlay",
    compare: "none",
    requiresHealthAccess: false,
    series: [{ seriesKey: "runs", metric: "run.count", groupBy: "status" }],
    formulas: [],
  },
  {
    id: "system-ai-cost-per-completed-run",
    title: "AI cost per completed run",
    description:
      "Charged AI spend per completed background run where populations match.",
    domain: "system",
    featured: false,
    availability: "blocked_evidence",
    unavailableReason:
      "ai.charged_cost includes interactive non-run calls while run.count includes runs without AI calls; populations do not match.",
    nextAction:
      "Add run-attributed AI cost and AI-enabled completed run base measures; use AI cost per call in the meantime.",
    defaultDays: 30,
    granularity: "day",
    layout: "overlay",
    compare: "none",
    requiresHealthAccess: false,
    series: [
      { seriesKey: "cost", metric: "ai.charged_cost" },
      { seriesKey: "runs", metric: "run.count" },
    ],
    formulas: [],
  },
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
  includeUnavailable?: boolean;
}): PlotFormulaStarter[] {
  const pool = params.includeUnavailable
    ? PLOT_FORMULA_STARTERS
    : SHIPPED_PLOT_STARTERS;
  const q = params.query?.trim().toLowerCase() ?? "";

  return pool.filter((starter) => {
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
  formulas: z
    .array(plotFormulaRequestSchema)
    .min(1)
    .max(PLOT_FORMULA_MAX_FORMULAS),
});

export interface StarterUrlState {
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

export interface StarterUrlSearchParams {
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

export interface EncodedStarterUrlResult {
  readonly params: StarterUrlSearchParams;
  readonly length: number;
  readonly exceedsRecommendedLength: boolean;
}

function stableJsonEqual(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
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

  const formulasToEncode =
    state.formulas && state.formulas.length > 0
      ? !baseStarter || !stableJsonEqual(state.formulas, baseStarter.formulas)
        ? state.formulas
        : undefined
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

export interface DecodedStarterUrlResult {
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
      const parsed = z
        .array(plotStarterSeriesSpecSchema)
        .min(1)
        .max(6)
        .safeParse(JSON.parse(raw.series));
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
