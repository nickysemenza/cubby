import { z } from "zod";

import { plainDate, uniqueBy } from "./base-entity";
import {
  expenseShortcode,
  projectShortcode,
  spendingCategoryShortcode,
} from "./identifiers";
import { money, moneyNullable, wholeCentAmount } from "./money";
import { projectStatusSchema } from "./project-fields";

export const CASH_FLOW_HORIZON_MONTHS = [6, 12, 24] as const;

export const cashFlowHorizonSchema = z.union([
  z.literal(CASH_FLOW_HORIZON_MONTHS[0]),
  z.literal(CASH_FLOW_HORIZON_MONTHS[1]),
  z.literal(CASH_FLOW_HORIZON_MONTHS[2]),
]);

/** Trailing complete household months averaged for the cash-flow baseline. */
export const CASH_FLOW_BASELINE_MONTHS = 12;

/** A category with spend in fewer of the baseline months than this is Irregular. */
export const CASH_FLOW_IRREGULAR_BELOW_ACTIVE_MONTHS = 3;

export const cashFlowIrregularModeSchema = z.enum(["grouped", "separate"]);

/** A what-if money movement; held in URL state only, never stored. */
export const cashFlowScenarioSchema = z
  .object({
    label: z.string().trim().min(1).max(80),
    date: plainDate,
    amount: wholeCentAmount.positive(),
    direction: z.enum(["inflow", "outflow"]),
    recurrence: z.enum(["once", "monthly"]),
    until: plainDate.optional(),
  })
  .refine((scenario) => !scenario.until || scenario.until >= scenario.date, {
    path: ["until"],
    message: "until must be on or after date",
  });
export type CashFlowScenario = z.infer<typeof cashFlowScenarioSchema>;

export const CASH_FLOW_MAX_SCENARIOS = 20;

const cashFlowCommitmentMoveSchema = z.object({
  id: expenseShortcode,
  date: plainDate,
});

export const cashFlowCommitmentMovesSchema = z
  .array(cashFlowCommitmentMoveSchema)
  .max(CASH_FLOW_MAX_SCENARIOS)
  .refine(
    ...uniqueBy<z.output<typeof cashFlowCommitmentMoveSchema>>(
      (move) => move.id,
      "A commitment can be moved only once",
    ),
  );

export const cashFlowProjectionInput = z.object({
  horizonMonths: cashFlowHorizonSchema.default(12),
  includeNotStarted: z.boolean().default(false),
  irregular: cashFlowIrregularModeSchema.default("grouped"),
  /** Root Spending Categories narrowing the baseline; omitted means all. */
  categoryIds: z.array(spendingCategoryShortcode).max(50).optional(),
  commitmentMoves: cashFlowCommitmentMovesSchema.optional(),
  scenarios: z
    .array(cashFlowScenarioSchema)
    .max(CASH_FLOW_MAX_SCENARIOS)
    .default([]),
});
export type CashFlowProjectionInput = z.input<typeof cashFlowProjectionInput>;
export type CashFlowProjectionArgs = z.output<typeof cashFlowProjectionInput>;

const month = z.string().regex(/^\d{4}-\d{2}$/u, "expected YYYY-MM");
const ledgerFilter = z.record(z.string(), z.string());

/** The Irregular row's key in grouped mode. */
export const CASH_FLOW_IRREGULAR_KEY = "irregular";

const cashFlowBaselineRow = z.object({
  /** Root SPC- code, `uncategorized`, `unclassified`, or `irregular`. */
  key: z.string(),
  label: z.string(),
  /** The root Spending Category's emoji; null for other buckets. */
  emoji: z.string().nullable(),
  irregular: z.boolean(),
  /** Months of the trailing window with nonzero net spend. */
  activeMonths: z.number().int().nonnegative(),
  trailingTotal: money,
  /** The part of `trailingTotal` whose category is only an AI suggestion; absent when none is. */
  suggestedTrailingTotal: money.optional(),
  /** Mean of the 12 months (trailing total ÷ 12). */
  monthly: money,
  /** Ledger search over this bucket's trailing window; null when grouped. */
  ledgerFilter: ledgerFilter.nullable(),
});
export type CashFlowBaselineRow = z.infer<typeof cashFlowBaselineRow>;

const projectRef = {
  id: projectShortcode,
  name: z.string(),
  emoji: z.string().nullable(),
  status: projectStatusSchema,
  estimate: money,
  /** Top of the estimate range; null when none is recorded. */
  estimateUpper: moneyNullable,
  actual: money,
  committed: money,
  remaining: money,
  budgetBalance: money,
  /** `remaining` if the upper estimate is reached; null without one. */
  remainingUpper: moneyNullable,
  /** Expenses with no recorded cost; they draw nothing from the envelope. */
  unpricedExpenseCount: z.number().int().nonnegative(),
  /** Net spend priced from an estimated exchange rate, inside `actual` and `committed`. */
  rateEstimatedSpend: money,
  endDate: plainDate.nullable(),
  dateConflict: z.boolean().optional(),
};

const cashFlowEnvelope = z.object({
  ...projectRef,
  /** Remaining spread over months after the horizon ends. */
  beyondHorizon: money,
});
export type CashFlowEnvelope = z.infer<typeof cashFlowEnvelope>;

const cashFlowUnscheduled = z.object(projectRef);
export type CashFlowUnscheduled = z.infer<typeof cashFlowUnscheduled>;

const cashFlowMonth = z.object({
  month,
  baseline: z.array(z.object({ key: z.string(), amount: money })),
  envelopes: z.array(z.object({ id: projectShortcode, amount: money })),
  committed: money,
  /** Part of `committed` dated before the current month. */
  committedOverdue: money,
  currentPlanOutflow: money,
  scenarioOutflow: money,
  scenarioInflow: money,
  outflow: money,
  /** scenarioInflow − outflow. */
  net: money,
});
export type CashFlowMonth = z.infer<typeof cashFlowMonth>;

const historicalMonth = z.object({
  month,
  recorded: money,
  hasRecordedAmounts: z.boolean(),
  hasUnpricedExpenses: z.boolean(),
  ledgerFilter,
});

/**
 * A forward monthly projection computed on read: a flat baseline from the
 * trailing 12 complete household months, project envelopes, committed
 * `future` Expenses, and URL-held scenarios. Nothing here is stored.
 */
export const cashFlowProjectionOut = z.object({
  currentMonth: month,
  baselineWindow: z.object({ from: plainDate, to: plainDate }),
  irregular: cashFlowIrregularModeSchema,
  baseline: z.array(cashFlowBaselineRow),
  history: z.object({
    months: z.array(historicalMonth),
    /**
     * Lowest and highest months among those with a priced entry, a recorded
     * $0 included. With no such month both are the window's first month and
     * `recordedMonths` is 0.
     */
    minimum: historicalMonth,
    maximum: historicalMonth,
    /** Months with at least one priced entry. */
    recordedMonths: z.number().int().nonnegative(),
    /** Months holding an unpriced Expense, so their total is incomplete. */
    incompleteMonths: z.number().int().nonnegative(),
    recordedTotal: money,
  }),
  estimateCoverage: z.object({
    projectsCovered: z.number().int().nonnegative(),
    projectsInScope: z.number().int().nonnegative(),
    excludedProjects: z.number().int().nonnegative(),
  }),
  commitments: z.array(
    z.object({
      id: expenseShortcode,
      name: z.string(),
      date: plainDate,
      amount: money.nullable(),
      scenarioDate: plainDate.nullable(),
    }),
  ),
  unavailableCommitmentMoves: z.array(expenseShortcode),
  envelopes: z.array(cashFlowEnvelope),
  months: z.array(cashFlowMonth),
  unscheduled: z.array(cashFlowUnscheduled),
  totals: z.object({
    baselineMonthly: money,
    currentPlanOutflow: money,
    committedInHorizon: money,
    horizonOutflow: money,
    horizonInflow: money,
    unscheduledTotal: money,
    /** Further project cost if every recorded upper estimate is reached. */
    upperEstimateExtra: money,
    /** Envelope remainder scheduled past the horizon. */
    beyondHorizon: money,
    /** Committed Expenses dated past the horizon. */
    committedBeyondHorizon: money,
    netAfterScenarios: money,
  }),
});
export type CashFlowProjectionOut = z.infer<typeof cashFlowProjectionOut>;
