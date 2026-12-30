import {
  CASH_FLOW_IRREGULAR_KEY,
  type CashFlowBaselineRow,
  type CashFlowEnvelope,
  type CashFlowMonth,
  type CashFlowProjectionArgs,
  type CashFlowProjectionOut,
  type CashFlowScenario,
  type CashFlowUnscheduled,
} from "@cubby/schemas/cash-flow";
import { FILTER_NONE } from "@cubby/schemas/filter-sentinel-fields";
import { expenseShortcode, projectShortcode } from "@cubby/schemas/identifiers";
import {
  HOUSEHOLD_PROJECT_SHORTCODE,
  type ProjectStatus,
} from "@cubby/schemas/project";
import {
  cents,
  dollars,
  nullableMinorToMoney,
} from "@cubby/schemas/values/money";
import { and, asc, inArray, isNull, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { sumBy } from "es-toolkit";

import { expenseDerivedReadSql } from "~/domains/expense/server/repo/expense-derived-read";
import { prepareExpenseDerivedRead } from "~/domains/expense/server/repo/lookup";
import {
  rootSpendingCategoryBucketFilter,
  rootSpendingCategoryJoins,
  rootSpendingCategoryKeySql,
  rootSpendingCategoryLabelSql,
} from "~/domains/expense/server/repo/spending-category-root";
import { projectRateEstimatedCents } from "~/domains/project/server/repo/analytics";
import {
  assignProjectBudgets,
  budgetRootIds,
} from "~/domains/project/server/repo/budget";
import { EMPTY_PROJECT_OWN_ROLLUP } from "~/domains/project/server/repo/helpers";
import {
  countUnpricedExpenses,
  loadProjectSubtreeRollups,
  type ProjectParentRow,
} from "~/domains/project/server/repo/subtree";
import { householdLocalDate, shiftPlainDate } from "~/lib/household-date";
import type { Database } from "~/server/db";
import { plannedExpense } from "~/server/db/computed/expense-aggregate-sql";
import { unwrapDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { expense, project, spendingCategory } from "~/server/db/schema";
import { recordEmojiByCode } from "~/server/entity-kernel/repo/entity-emoji-read";
import { createAppError } from "~/server/errors/app-error";

const BASELINE_MONTHS = 12;
/** A category with spend in fewer of the 12 months than this is Irregular,
 * a display grouping only: every category carries the same mean. */
const IRREGULAR_BELOW_ACTIVE_MONTHS = 3;

const monthIndex = (month: string): number => {
  const [year = 0, mon = 1] = month.split("-").map(Number);
  return year * 12 + (mon - 1);
};

/** "YYYY-MM" shifted by whole months. */
const shiftMonth = (month: string, months: number): string => {
  const index = monthIndex(month) + months;
  return `${Math.floor(index / 12)}-${String((index % 12) + 1).padStart(2, "0")}`;
};
const monthOf = (plainDate: string) => plainDate.slice(0, 7);

/** A Ledger search with only its set params. */
const definedEntries = (
  params: Readonly<Record<string, string | undefined>>,
): Record<string, string> =>
  Object.fromEntries(
    Object.entries(params).filter(
      (entry): entry is [string, string] => entry[1] !== undefined,
    ),
  );

const scenarioMonths = (
  scenario: CashFlowScenario,
  first: string,
  last: string,
): string[] => {
  const start = monthOf(scenario.date);
  if (scenario.recurrence === "once")
    return start >= first && start <= last ? [start] : [];
  const end = scenario.until ? monthOf(scenario.until) : last;
  const months: string[] = [];
  for (
    let month = start < first ? first : start;
    month <= end && month <= last;
    month = shiftMonth(month, 1)
  )
    months.push(month);
  return months;
};

type BaselineShare = {
  month: string;
  key: string;
  label: string;
  cents: string | null;
  /** The part of `cents` that rests on AI suggestions; null when none does. */
  suggestedCents: string | null;
  hasUnpricedExpenses: boolean;
};

/**
 * Landed spend over the trailing complete months, per month and root
 * Spending Category bucket, from the joint allocator's shares. A share counts
 * when it has no live project or sits on the standing Household project;
 * spend on any other project is that project's envelope instead.
 */
async function loadBaselineShares(
  db: Database,
  window: { from: string; to: string },
): Promise<BaselineShare[]> {
  const read = await prepareExpenseDerivedRead(db, {
    dateFrom: window.from,
    dateTo: window.to,
    future: false,
  });
  const shares = expenseDerivedReadSql("shares", {
    scope: read.scope,
    expenseIds: read.expenseIds,
    suggested: true,
  });
  const shareProject = alias(project, "cashFlowShareProject");
  const { roots, root } = rootSpendingCategoryJoins;
  const monthSql = sql<string>`to_char(${expense.date}, 'YYYY-MM')`;
  return unwrapDb(db)
    .select({
      month: monthSql,
      key: rootSpendingCategoryKeySql,
      label: rootSpendingCategoryLabelSql,
      cents: sql<
        string | null
      >`sum(allocation."attributedCents"::bigint)::text`,
      suggestedCents: sql<
        string | null
      >`(sum(allocation."attributedCents"::bigint) filter (where allocation.suggested))::text`,
      hasUnpricedExpenses: sql<boolean>`bool_or(${expense.cost} IS NULL)`,
    })
    .from(expense)
    .innerJoin(
      sql`(${shares}) allocation`,
      sql`allocation."expenseId" = ${expense.id}`,
    )
    .leftJoin(
      shareProject,
      and(
        sql`${shareProject.id} = allocation."projectId"`,
        notDeleted(shareProject),
      ),
    )
    .leftJoin(roots.table, roots.on)
    .leftJoin(root.table, root.on)
    .where(
      and(
        read.where,
        sql`(${shareProject.id} IS NULL OR ${shareProject.shortcode} = ${HOUSEHOLD_PROJECT_SHORTCODE})`,
      ),
    )
    .groupBy(
      monthSql,
      rootSpendingCategoryKeySql,
      rootSpendingCategoryLabelSql,
    );
}

/** Source rows stay signed so a moved credit has the same value as before. */
const loadCommitted = (db: Database) =>
  unwrapDb(db)
    .select({
      id: expense.shortcode,
      name: expense.name,
      date: sql<string>`${expense.date}::text`,
      cost: expense.cost,
    })
    .from(expense)
    .where(and(notDeleted(expense), plannedExpense()))
    .orderBy(asc(expense.date), asc(expense.shortcode));

async function assertRootCategories(db: Database, codes: readonly string[]) {
  const live = await unwrapDb(db)
    .select({ shortcode: spendingCategory.shortcode })
    .from(spendingCategory)
    .where(
      and(
        inArray(spendingCategory.shortcode, [...codes]),
        isNull(spendingCategory.parentId),
        notDeleted(spendingCategory),
      ),
    );
  const found = new Set(live.map((row) => row.shortcode));
  const missing = codes.filter((code) => !found.has(code));
  if (missing.length > 0)
    throw createAppError(
      "SPENDING_CATEGORY_NOT_FOUND",
      `Not a live root Spending Category: ${missing.join(", ")}. categoryIds takes root categories only.`,
    );
}

/** Absent when no row rests on a suggestion, so a present 0 is a net of some. */
function suggestedTrailingTotal(rows: readonly { suggestedCents?: number }[]) {
  const suggested = rows.flatMap((row) => row.suggestedCents ?? []);
  return suggested.length > 0
    ? { suggestedTrailingTotal: dollars(sumBy(suggested, (cents) => cents)) }
    : {};
}

const COUNTED_STATUSES = new Set<ProjectStatus>([
  "in_progress",
  "not_started",
  "planning",
]);

function summarizeCommitted(
  committedRows: Awaited<ReturnType<typeof loadCommitted>>,
  commitmentMoves: CashFlowProjectionArgs["commitmentMoves"],
  currentMonth: string,
  lastMonth: string,
) {
  const moveById = new Map(
    commitmentMoves?.map((move) => [move.id, move.date]),
  );
  const commitments = committedRows.map((row) => {
    const id = expenseShortcode.parse(row.id);
    const scenarioDate = row.cost === null ? null : (moveById.get(id) ?? null);
    if (scenarioDate !== null) moveById.delete(id);
    return {
      id,
      name: row.name,
      date: row.date,
      amount: nullableMinorToMoney(row.cost),
      scenarioDate,
    };
  });
  const committedByMonth = new Map<
    string,
    { total: number; overdue: number }
  >();
  const planCommittedByMonth = new Map<string, number>();
  let committedBeyondCents = 0;
  let committedInHorizonCents = 0;
  for (const row of commitments) {
    if (row.amount === null) continue;
    const amount = cents(row.amount);
    const planMonth = monthOf(row.date);
    const planTarget = planMonth < currentMonth ? currentMonth : planMonth;
    planCommittedByMonth.set(
      planTarget,
      (planCommittedByMonth.get(planTarget) ?? 0) + amount,
    );

    const month = monthOf(row.scenarioDate ?? row.date);
    if (month > lastMonth) {
      committedBeyondCents += amount;
      continue;
    }
    const target = month < currentMonth ? currentMonth : month;
    const entry = committedByMonth.get(target) ?? { total: 0, overdue: 0 };
    entry.total += amount;
    if (month < currentMonth) entry.overdue += amount;
    committedByMonth.set(target, entry);
    committedInHorizonCents += amount;
  }
  return {
    commitments,
    unavailableCommitmentMoves: [...moveById.keys()],
    committedByMonth,
    planCommittedByMonth,
    committedBeyondCents,
    committedInHorizonCents,
  };
}

/**
 * Forward monthly cash flow, computed on read ("Cash flow" in
 * docs/household-finance-analytics.md). `today` exists for tests; the
 * operation always passes the household's current day.
 */
export async function cashFlowProjection(
  db: Database,
  input: CashFlowProjectionArgs,
  today: string = householdLocalDate(),
): Promise<CashFlowProjectionOut> {
  const currentMonth = monthOf(today);
  const lastMonth = shiftMonth(currentMonth, input.horizonMonths - 1);
  const horizon = Array.from({ length: input.horizonMonths }, (_, index) =>
    shiftMonth(currentMonth, index),
  );
  const windowMonths = Array.from({ length: BASELINE_MONTHS }, (_, index) =>
    shiftMonth(currentMonth, index - BASELINE_MONTHS),
  );
  const baselineWindow = {
    from: `${windowMonths[0]}-01`,
    to: shiftPlainDate(`${currentMonth}-01`, -1),
  };
  const categoryIds = input.categoryIds?.length ? input.categoryIds : null;
  if (categoryIds) await assertRootCategories(db, categoryIds);

  const [shares, committedRows, tree, rateEstimated] = await Promise.all([
    loadBaselineShares(db, baselineWindow),
    loadCommitted(db),
    loadProjectSubtreeRollups(db),
    projectRateEstimatedCents(db),
  ]);

  // Baseline: per bucket, 12 monthly net figures with empty months as 0.
  type BaselineBucket = {
    label: string;
    byMonth: Map<string, number>;
    suggestedCents?: number;
  };
  const buckets = new Map<string, BaselineBucket>();
  const narrowed = categoryIds ? new Set<string>(categoryIds) : null;
  const householdLedgerFilter = {
    future: "false",
    project: `${FILTER_NONE},${HOUSEHOLD_PROJECT_SHORTCODE}`,
    includeSubProjects: "false",
    ...(categoryIds
      ? {
          spendingCategory: categoryIds.join(","),
          includeSubSpendingCategories: "true",
        }
      : {}),
  };
  const observed = new Map<
    string,
    { cents: number; hasRecordedAmounts: boolean; hasUnpricedExpenses: boolean }
  >();
  for (const share of shares) {
    if (narrowed && !narrowed.has(share.key)) continue;
    const observation = observed.get(share.month) ?? {
      cents: 0,
      hasRecordedAmounts: false,
      hasUnpricedExpenses: false,
    };
    const shareCents = share.cents === null ? null : Number(share.cents);
    observation.cents += shareCents ?? 0;
    observation.hasRecordedAmounts ||= share.cents !== null;
    observation.hasUnpricedExpenses ||= share.hasUnpricedExpenses;
    observed.set(share.month, observation);
    if (shareCents === null) continue;
    const bucket: BaselineBucket = buckets.get(share.key) ?? {
      label: share.label,
      byMonth: new Map(),
    };
    bucket.byMonth.set(
      share.month,
      (bucket.byMonth.get(share.month) ?? 0) + shareCents,
    );
    if (share.suggestedCents !== null)
      bucket.suggestedCents =
        (bucket.suggestedCents ?? 0) + Number(share.suggestedCents);
    buckets.set(share.key, bucket);
  }
  const categoryRows = [...buckets.entries()].map(([key, bucket]) => {
    const series = windowMonths.map((month) => bucket.byMonth.get(month) ?? 0);
    const activeMonths = series.filter((value) => value !== 0).length;
    const totalCents = series.reduce((sum, value) => sum + value, 0);
    const irregular = activeMonths < IRREGULAR_BELOW_ACTIVE_MONTHS;
    // The mean (trailing total ÷ 12), so the baseline reconciles to trailing
    // spend: a median zeroes any category idle in more than half the months, however
    // large its spend. Grouped and separate modes sum these same whole-cent
    // figures, so they reconcile exactly.
    const monthlyCents = Math.round(totalCents / BASELINE_MONTHS);
    return {
      key,
      label: bucket.label,
      irregular,
      activeMonths,
      totalCents,
      monthlyCents,
      suggestedCents: bucket.suggestedCents,
    };
  });
  categoryRows.sort(
    (a, b) => b.monthlyCents - a.monthlyCents || a.label.localeCompare(b.label),
  );
  type UnmarkedBaselineRow = Omit<CashFlowBaselineRow, "emoji">;
  const toRow = (row: (typeof categoryRows)[number]): UnmarkedBaselineRow => ({
    key: row.key,
    label: row.label,
    irregular: row.irregular,
    activeMonths: row.activeMonths,
    trailingTotal: dollars(row.totalCents),
    ...suggestedTrailingTotal([row]),
    monthly: dollars(row.monthlyCents),
    ledgerFilter: {
      ...definedEntries(rootSpendingCategoryBucketFilter(row.key)),
      dateFrom: baselineWindow.from,
      dateTo: baselineWindow.to,
      future: householdLedgerFilter.future,
      project: householdLedgerFilter.project,
      includeSubProjects: householdLedgerFilter.includeSubProjects,
    },
  });
  const irregularRows = categoryRows.filter((row) => row.irregular);
  const baselineRows: UnmarkedBaselineRow[] =
    input.irregular === "separate" || irregularRows.length === 0
      ? categoryRows.map(toRow)
      : [
          ...categoryRows.filter((row) => !row.irregular).map(toRow),
          {
            key: CASH_FLOW_IRREGULAR_KEY,
            label: "Irregular",
            irregular: true,
            activeMonths: new Set(
              irregularRows.flatMap((row) =>
                windowMonths.filter(
                  (month) =>
                    (buckets.get(row.key)?.byMonth.get(month) ?? 0) !== 0,
                ),
              ),
            ).size,
            trailingTotal: dollars(
              irregularRows.reduce((sum, row) => sum + row.totalCents, 0),
            ),
            ...suggestedTrailingTotal(irregularRows),
            monthly: dollars(
              irregularRows.reduce((sum, row) => sum + row.monthlyCents, 0),
            ),
            ledgerFilter: null,
          },
        ];
  const baselineMonthlyCents = categoryRows.reduce(
    (sum, row) => sum + row.monthlyCents,
    0,
  );

  const observedMonths = windowMonths.map((month) => {
    const entry = observed.get(month);
    return {
      month,
      recorded: dollars(entry?.cents ?? 0),
      hasRecordedAmounts: entry?.hasRecordedAmounts ?? false,
      hasUnpricedExpenses: entry?.hasUnpricedExpenses ?? false,
      ledgerFilter: {
        ...householdLedgerFilter,
        dateFrom: `${month}-01`,
        dateTo: shiftPlainDate(`${shiftMonth(month, 1)}-01`, -1),
      },
    };
  });
  // Only months with a priced entry are observations; a recorded $0 is one.
  const recordedMonths = observedMonths.filter((row) => row.hasRecordedAmounts);
  const comparable =
    recordedMonths.length > 0 ? recordedMonths : observedMonths;
  const history = {
    months: observedMonths,
    minimum: comparable.reduce((min, row) =>
      row.recorded < min.recorded ? row : min,
    ),
    maximum: comparable.reduce((max, row) =>
      row.recorded > max.recorded ? row : max,
    ),
    recordedMonths: recordedMonths.length,
    incompleteMonths: observedMonths.filter((row) => row.hasUnpricedExpenses)
      .length,
    recordedTotal: dollars(
      [...observed.values()].reduce((sum, row) => sum + row.cents, 0),
    ),
  };

  // Envelopes (decisions 15–16).
  const { allRows, rowsById, ownRollups, dateWindows } = tree;
  const isEligible = (row: ProjectParentRow) =>
    row.shortcode !== HOUSEHOLD_PROJECT_SHORTCODE &&
    COUNTED_STATUSES.has(row.status) &&
    (row.status !== "not_started" || input.includeNotStarted);
  const projectRows = allRows.filter(
    (row) => row.shortcode !== HOUSEHOLD_PROJECT_SHORTCODE,
  );
  const eligibleProjects = projectRows.filter(isEligible);
  const budgets = assignProjectBudgets(
    tree,
    budgetRootIds(rowsById),
    isEligible,
  );
  const projectsCovered = eligibleProjects.filter((row) =>
    budgets.coveredIds.has(row.id),
  ).length;
  const envelopeById = new Map(
    budgets.envelopes.map((envelope) => [envelope.id, envelope]),
  );
  const envelopes: Omit<CashFlowEnvelope, "emoji">[] = [];
  const unscheduled: Omit<CashFlowUnscheduled, "emoji">[] = [];
  const envelopeCents = new Map<string, Map<string, number>>();
  let beyondHorizonCents = 0;
  let upperEstimateExtraCents = 0;
  for (const row of eligibleProjects) {
    const envelope = envelopeById.get(row.id);
    if (!envelope) continue;
    const { estimateCents, upperCents, memberIds } = envelope;
    if (Math.max(estimateCents, upperCents ?? 0) <= 0) continue;
    // Each project draws down one envelope, so its spend counts once.
    const own = memberIds.map(
      (id) => ownRollups.get(id) ?? EMPTY_PROJECT_OWN_ROLLUP,
    );
    const actual = sumBy(
      own,
      (rollup) => cents(rollup.actualSpent) - cents(rollup.credits),
    );
    const committed = sumBy(own, (rollup) => cents(rollup.committedSpent));
    // Net spend (decision 15): `spent` already includes committed and nets
    // credits, so a refund restores the envelope.
    const spentCents = sumBy(own, (rollup) => cents(rollup.spent));
    const budgetBalance = estimateCents - spentCents;
    const remainingCents = Math.max(0, budgetBalance);
    const remainingUpperCents =
      upperCents === null ? null : Math.max(0, upperCents - spentCents);
    if (remainingUpperCents !== null)
      upperEstimateExtraCents += remainingUpperCents - remainingCents;
    const window = dateWindows.get(row.id);
    const endDate = window?.effectiveEnd ?? null;
    const dateConflict =
      !!window?.effectiveStart &&
      endDate !== null &&
      window.effectiveStart > endDate;
    const base = {
      id: projectShortcode.parse(row.shortcode),
      name: row.name,
      status: row.status,
      estimate: dollars(estimateCents),
      estimateUpper: upperCents === null ? null : dollars(upperCents),
      actual: dollars(actual),
      committed: dollars(committed),
      remaining: dollars(remainingCents),
      budgetBalance: dollars(budgetBalance),
      remainingUpper:
        remainingUpperCents === null ? null : dollars(remainingUpperCents),
      unpricedExpenseCount: countUnpricedExpenses(tree, memberIds),
      rateEstimatedSpend: dollars(
        sumBy(memberIds, (id) => rateEstimated.get(id) ?? 0),
      ),
      endDate,
      dateConflict,
    };
    if (dateConflict || endDate === null || endDate <= today) {
      unscheduled.push(base);
      continue;
    }
    // Spread cents across the full duration, with any extra cents first.
    const monthCount =
      monthIndex(monthOf(endDate)) - monthIndex(currentMonth) + 1;
    const monthlyCents = Math.floor(remainingCents / monthCount);
    const extraCents = remainingCents - monthlyCents * monthCount;
    const scheduledMonths = Math.min(monthCount, horizon.length);
    const byMonth = new Map<string, number>();
    for (let index = 0; index < scheduledMonths; index++) {
      byMonth.set(horizon[index]!, monthlyCents + (index < extraCents ? 1 : 0));
    }
    const beyond =
      remainingCents -
      (monthlyCents * scheduledMonths + Math.min(scheduledMonths, extraCents));
    beyondHorizonCents += beyond;
    envelopeCents.set(row.shortcode, byMonth);
    envelopes.push({ ...base, beyondHorizon: dollars(beyond) });
  }

  const {
    commitments,
    unavailableCommitmentMoves,
    committedByMonth,
    planCommittedByMonth,
    committedBeyondCents,
    committedInHorizonCents,
  } = summarizeCommitted(
    committedRows,
    input.commitmentMoves,
    currentMonth,
    lastMonth,
  );

  const scenarioCents = new Map<string, { inflow: number; outflow: number }>();
  for (const scenario of input.scenarios) {
    for (const month of scenarioMonths(scenario, currentMonth, lastMonth)) {
      const entry = scenarioCents.get(month) ?? { inflow: 0, outflow: 0 };
      entry[scenario.direction] += cents(scenario.amount);
      scenarioCents.set(month, entry);
    }
  }

  let horizonOutflowCents = 0;
  let currentPlanOutflowCents = 0;
  let horizonInflowCents = 0;
  const months: CashFlowMonth[] = horizon.map((month) => {
    const monthEnvelopes = envelopes
      .map((envelope) => ({
        id: envelope.id,
        cents: envelopeCents.get(envelope.id)?.get(month) ?? 0,
      }))
      .filter((entry) => entry.cents !== 0);
    const envelopeTotal = monthEnvelopes.reduce((sum, e) => sum + e.cents, 0);
    const committed = committedByMonth.get(month) ?? { total: 0, overdue: 0 };
    const scenario = scenarioCents.get(month) ?? { inflow: 0, outflow: 0 };
    const outflow =
      baselineMonthlyCents + envelopeTotal + committed.total + scenario.outflow;
    const currentPlanOutflow =
      baselineMonthlyCents +
      envelopeTotal +
      (planCommittedByMonth.get(month) ?? 0);
    currentPlanOutflowCents += currentPlanOutflow;
    horizonOutflowCents += outflow;
    horizonInflowCents += scenario.inflow;
    return {
      month,
      baseline: baselineRows.map((row) => ({
        key: row.key,
        amount: row.monthly,
      })),
      envelopes: monthEnvelopes.map((entry) => ({
        id: entry.id,
        amount: dollars(entry.cents),
      })),
      committed: dollars(committed.total),
      committedOverdue: dollars(committed.overdue),
      currentPlanOutflow: dollars(currentPlanOutflow),
      scenarioOutflow: dollars(scenario.outflow),
      scenarioInflow: dollars(scenario.inflow),
      outflow: dollars(outflow),
      net: dollars(scenario.inflow - outflow),
    };
  });

  const [categoryEmoji, projectEmoji] = await Promise.all([
    recordEmojiByCode(
      db,
      "spendingCategory",
      baselineRows.map((row) => row.key),
    ),
    recordEmojiByCode(
      db,
      "project",
      [...envelopes, ...unscheduled].map((row) => row.id),
    ),
  ]);
  const projectMark = <Row extends { id: string }>(row: Row) => ({
    ...row,
    emoji: projectEmoji.get(row.id) ?? null,
  });

  return {
    currentMonth,
    baselineWindow,
    irregular: input.irregular,
    history,
    commitments,
    unavailableCommitmentMoves,
    estimateCoverage: {
      projectsCovered,
      projectsInScope: eligibleProjects.length,
      excludedProjects: projectRows.length - eligibleProjects.length,
    },
    baseline: baselineRows.map((row) => ({
      ...row,
      emoji: categoryEmoji.get(row.key) ?? null,
    })),
    envelopes: envelopes.map(projectMark),
    months,
    unscheduled: unscheduled.map(projectMark),
    totals: {
      baselineMonthly: dollars(baselineMonthlyCents),
      currentPlanOutflow: dollars(currentPlanOutflowCents),
      committedInHorizon: dollars(committedInHorizonCents),
      horizonOutflow: dollars(horizonOutflowCents),
      horizonInflow: dollars(horizonInflowCents),
      unscheduledTotal: dollars(
        unscheduled.reduce((sum, row) => sum + cents(row.remaining), 0),
      ),
      upperEstimateExtra: dollars(upperEstimateExtraCents),
      beyondHorizon: dollars(beyondHorizonCents),
      committedBeyondHorizon: dollars(committedBeyondCents),
      netAfterScenarios: dollars(horizonInflowCents - horizonOutflowCents),
    },
  };
}
