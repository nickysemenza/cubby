import {
  cashFlowProjectionInput,
  type CashFlowProjectionInput,
} from "@cubby/schemas/cash-flow";
import {
  expenseShortcode,
  type ProjectId,
  type SpendingCategoryId,
} from "@cubby/schemas/identifiers";
import { testShortcode } from "@cubby/schemas/testing";
import { nullableWholeCentToMinor } from "@cubby/schemas/values/money";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import { getDb } from "~/server/db/helpers/core";
import { project } from "~/server/db/schema";
import { insertPayloadWithIdentity } from "~/server/entity-kernel/repo/entity-identity-writer";

import { cashFlowProjection } from "./projection";

// Current month 2026-10; the baseline window is 2025-10-01..2026-09-30.
const TODAY = "2026-10-17";
const ctx = withTestDb();

const spend = (
  name: string,
  cost: number | null,
  date: string,
  links: {
    spendingCategoryId?: SpendingCategoryId;
    projectId?: ProjectId;
    future?: boolean;
  } = {},
) =>
  insertWithShortcode(ctx.db, "expense", {
    name: `synthetic cash flow ${name}`,
    cost: nullableWholeCentToMinor(cost),
    date,
    lineKind: "principal",
    costType: "materials",
    trade: "other",
    future: links.future ?? false,
    ...(links.spendingCategoryId
      ? { spendingCategoryId: links.spendingCategoryId }
      : {}),
    ...(links.projectId ? { projectId: links.projectId } : {}),
  });

const projectRow = (
  name: string,
  fields: Partial<typeof project.$inferInsert> = {},
) =>
  insertWithShortcode(ctx.db, "project", {
    name: `Synthetic ${name}`,
    status: "in_progress",
    ...fields,
  });

/**
 * Regular root: 6 of 12 months at $100 (one on the Household project), so
 * the mean is $50 only when empty months count as zero, Household spend
 * counts, and other-project spend does not. Two sparse roots are Irregular.
 */
const fixture = async () => {
  const household = await getDb(ctx.db).transaction((tx) =>
    insertPayloadWithIdentity(tx, project, "project", {
      shortcode: testShortcode("project", "PRJ-HSHD"),
      name: "Household project",
      status: "in_progress",
      costEstimate: 9000,
    }),
  );
  const regular = await insertWithShortcode(ctx.db, "spendingCategory", {
    name: "Synthetic regular root",
  });
  const regularChild = await insertWithShortcode(ctx.db, "spendingCategory", {
    name: "Synthetic regular child",
    parentId: regular.id,
  });
  const sparse = await insertWithShortcode(ctx.db, "spendingCategory", {
    name: "Synthetic sparse root",
  });
  const rare = await insertWithShortcode(ctx.db, "spendingCategory", {
    name: "Synthetic rare root",
  });

  const renovation = await projectRow("renovation", {
    costEstimate: 1000,
    endDate: "2027-01-31",
  });
  const longRun = await projectRow("long run", {
    costEstimate: 1200,
    endDate: "2027-11-30",
  });
  const unscheduled = await projectRow("unscheduled", { costEstimate: 400 });
  await projectRow("planning without estimate", { status: "planning" });
  const notStarted = await projectRow("not started", {
    status: "not_started",
    costEstimate: 600,
    endDate: "2027-03-31",
  });
  await projectRow("covered child", {
    costEstimate: 100,
    endDate: "2027-01-31",
    parentProjectId: renovation.id,
  });

  for (const month of ["2025-11", "2025-12", "2026-01", "2026-02", "2026-03"])
    await spend(`regular ${month}`, 100, `${month}-10`, {
      spendingCategoryId: regularChild.id,
    });
  await spend("household regular", 100, "2026-04-10", {
    spendingCategoryId: regular.id,
    projectId: household!.id,
  });
  // Project spend is the project's envelope, never baseline.
  await spend("renovation actual", 500, "2026-05-10", {
    spendingCategoryId: regular.id,
    projectId: renovation.id,
  });
  // Outside the trailing complete months.
  await spend("current month", 1000, "2026-10-05", {
    spendingCategoryId: regular.id,
  });
  await spend("before window", 1000, "2025-09-30", {
    spendingCategoryId: regular.id,
  });

  await spend("sparse a", 120, "2026-02-10", { spendingCategoryId: sparse.id });
  await spend("sparse b", 240, "2026-06-10", { spendingCategoryId: sparse.id });
  await spend("rare", 50, "2026-08-10", { spendingCategoryId: rare.id });

  // Committed: a project's own (subtracted from its envelope), an overdue
  // one inside the window (never baseline), and one past the horizon.
  await spend("renovation committed", 200, "2026-12-10", {
    projectId: renovation.id,
    future: true,
  });
  await spend("overdue committed", 80, "2026-08-15", {
    spendingCategoryId: regular.id,
    future: true,
  });
  await spend("far committed", 999, "2028-01-01", { future: true });

  return {
    regular,
    sparse,
    rare,
    renovation,
    longRun,
    unscheduled,
    notStarted,
  };
};

const project6 = (input: Partial<CashFlowProjectionInput> = {}) =>
  cashFlowProjection(
    ctx.db,
    cashFlowProjectionInput.parse({ horizonMonths: 6, ...input }),
    TODAY,
  );

describe("cashFlowProjection", () => {
  it("preserves signed observations and distinguishes zero from missing amounts", async () => {
    await spend("refund", -34.21, "2025-10-02");
    await spend("zero", 0, "2025-12-02");
    await spend("unpriced", null, "2026-01-03");
    await spend("positive", 52.76, "2026-05-03");
    const out = await project6();

    expect(out.history.recordedTotal).toBe(18.55);
    expect(out.history.minimum).toMatchObject({
      month: "2025-10",
      recorded: -34.21,
      ledgerFilter: { dateFrom: "2025-10-01", dateTo: "2025-10-31" },
    });
    expect(out.history.maximum).toMatchObject({
      month: "2026-05",
      recorded: 52.76,
    });
    expect(out.history.months.slice(1, 4)).toMatchObject([
      { recorded: 0, hasRecordedAmounts: false, hasUnpricedExpenses: false },
      { recorded: 0, hasRecordedAmounts: true, hasUnpricedExpenses: false },
      { recorded: 0, hasRecordedAmounts: false, hasUnpricedExpenses: true },
    ]);
  });

  it("takes the observed range from recorded months only and flags incomplete ones", async () => {
    await spend("first", 40, "2025-11-03");
    await spend("priced", 90, "2026-02-03");
    await spend("unpriced sibling", null, "2026-02-04");
    const { history, totals } = await project6();
    // Ten empty months no longer read as a $0 minimum, but still average in.
    expect(history.minimum).toMatchObject({ month: "2025-11", recorded: 40 });
    expect(history.maximum).toMatchObject({
      month: "2026-02",
      recorded: 90,
      hasUnpricedExpenses: true,
    });
    expect(history).toMatchObject({ recordedMonths: 2, incompleteMonths: 1 });
    expect(totals.baselineMonthly).toBe(10.83);
  });

  it("keeps the window's first month as the range when nothing is recorded", async () => {
    const { history } = await project6();
    expect(history).toMatchObject({
      recordedMonths: 0,
      incompleteMonths: 0,
      minimum: { month: "2025-10", hasRecordedAmounts: false },
      maximum: { month: "2025-10", hasRecordedAmounts: false },
    });
  });

  it("keeps conflicting explicit and derived dates out of the schedule", async () => {
    const parent = await projectRow("conflicting dates", {
      costEstimate: 100,
      endDate: "2027-01-01",
    });
    await projectRow("later child", {
      parentProjectId: parent.id,
      startDate: "2027-02-01",
    });
    const out = await project6();
    expect(out.envelopes).toHaveLength(0);
    expect(out.unscheduled).toMatchObject([
      { id: parent.shortcode, dateConflict: true, remaining: 100 },
    ]);
  });

  it("plans an extra sub-project beside its parent and draws each down once", async () => {
    const parent = await projectRow("inclusive parent", {
      costEstimate: 1000,
      costEstimateUpper: 1250,
      endDate: "2027-02-01",
    });
    const included = await projectRow("included part", {
      costEstimate: 300,
      parentProjectId: parent.id,
    });
    const extra = await projectRow("extra part", {
      costEstimate: 200,
      estimateMode: "extra",
      parentProjectId: parent.id,
      endDate: "2027-02-01",
    });
    await spend("included spend", 100.1, "2026-09-02", {
      projectId: included.id,
    });
    await spend("extra spend", 50.2, "2026-09-02", { projectId: extra.id });
    await spend("extra credit", -10.05, "2026-09-03", { projectId: extra.id });
    await spend("unpriced", null, "2026-09-03", { projectId: extra.id });
    const out = await project6();
    const byId = new Map(out.envelopes.map((row) => [String(row.id), row]));
    expect(byId.size).toBe(2);
    expect(byId.get(parent.shortcode)).toMatchObject({
      estimate: 1000,
      estimateUpper: 1250,
      actual: 100.1,
      budgetBalance: 899.9,
      remainingUpper: 1149.9,
      unpricedExpenseCount: 0,
    });
    expect(byId.get(extra.shortcode)).toMatchObject({
      estimate: 200,
      estimateUpper: null,
      actual: 40.15,
      budgetBalance: 159.85,
      unpricedExpenseCount: 1,
    });
    expect(out.totals.upperEstimateExtra).toBe(250);
    expect(out.estimateCoverage.projectsCovered).toBe(3);
  });

  it("plans a live sub-project whose estimated parent is done", async () => {
    const parent = await projectRow("finished parent", {
      status: "done",
      costEstimate: 1000,
    });
    const child = await projectRow("live child", {
      costEstimate: 200,
      parentProjectId: parent.id,
      endDate: "2027-02-01",
    });
    const out = await project6();
    expect(out.envelopes).toMatchObject([
      { id: child.shortcode, estimate: 200, remaining: 200 },
    ]);
  });

  it("separates foreign spend still priced at an estimated rate", async () => {
    const trip = await projectRow("trip", { costEstimate: 500 });
    const vendor = await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic foreign vendor",
    });
    const purchase = await insertWithShortcode(ctx.db, "purchase", {
      vendorId: vendor.id,
      date: "2026-09-02",
      sourceCurrency: "EUR",
      fxStatus: "estimated",
      fxRate: 1.1,
    });
    await insertWithShortcode(ctx.db, "expense", {
      name: "synthetic foreign line",
      cost: nullableWholeCentToMinor(110),
      sourceCurrency: "EUR",
      sourceCostMinor: 10_000,
      date: "2026-09-02",
      lineKind: "principal",
      costType: "materials",
      trade: "other",
      purchaseId: purchase.id,
      projectId: trip.id,
    });
    await spend("settled", 40, "2026-09-03", { projectId: trip.id });
    const out = await project6();
    expect(out.unscheduled).toMatchObject([
      {
        id: trip.shortcode,
        actual: 150,
        remaining: 350,
        rateEstimatedSpend: 110,
      },
    ]);
  });

  it("moves a signed commitment once and keeps the current plan and horizon total", async () => {
    const budget = await projectRow("inclusive", {
      costEstimate: 500,
      endDate: "2027-02-01",
    });
    const child = await projectRow("portion", {
      costEstimate: 100,
      parentProjectId: budget.id,
    });
    const credit = await spend("planned credit", -12.34, "2026-11-01", {
      future: true,
      projectId: child.id,
    });
    const first = await project6();
    const moved = await project6({
      commitmentMoves: [
        { id: expenseShortcode.parse(credit.shortcode), date: "2026-12-01" },
      ],
    });
    expect(moved.history).toEqual(first.history);
    expect(moved.envelopes).toEqual(first.envelopes);
    expect(moved.envelopes).toMatchObject([
      { id: budget.shortcode, committed: -12.34, remaining: 512.34 },
    ]);
    expect(moved.estimateCoverage).toMatchObject({
      projectsCovered: 2,
      projectsInScope: 2,
    });
    expect(moved.months[1]).toMatchObject({
      committed: 0,
      currentPlanOutflow: first.months[1]?.outflow,
    });
    expect(moved.months[2]?.committed).toBe(-12.34);
    expect(moved.totals.horizonOutflow).toBe(first.totals.horizonOutflow);
    expect(moved.totals.currentPlanOutflow).toBe(first.totals.horizonOutflow);
  });

  it("keeps a signed over-budget balance and clamps only schedulable cost", async () => {
    const budget = await projectRow("over budget", {
      costEstimate: 500,
      endDate: "2027-02-01",
    });
    await spend("recorded spending", 600.05, "2026-09-02", {
      projectId: budget.id,
    });
    const out = await project6();
    expect(out.envelopes[0]).toMatchObject({
      actual: 600.05,
      budgetBalance: -100.05,
      remaining: 0,
    });
  });

  it("carries a lumpy category at its mean so the baseline reconciles to trailing spend", async () => {
    await fixture();
    const lumpy = await insertWithShortcode(ctx.db, "spendingCategory", {
      name: "Synthetic lumpy root",
    });
    // Active in 4 of 12 months: its median is $0, its mean is $100.
    for (const month of ["2025-12", "2026-03", "2026-06", "2026-09"])
      await spend(`lumpy ${month}`, 300, `${month}-15`, {
        spendingCategoryId: lumpy.id,
      });
    const out = await project6({ irregular: "separate" });
    expect(
      out.baseline.find((entry) => entry.key === lumpy.shortcode),
    ).toMatchObject({
      irregular: false,
      activeMonths: 4,
      trailingTotal: 1200,
      monthly: 100,
    });
    const trailing = out.baseline.reduce(
      (sum, entry) => sum + entry.trailingTotal,
      0,
    );
    expect(out.totals.baselineMonthly).toBeCloseTo(trailing / 12, 1);
  });

  it("builds the baseline from Household and no-project spend with empty months as zero", async () => {
    const { regular } = await fixture();
    const out = await project6({ irregular: "separate" });
    expect(out.currentMonth).toBe("2026-10");
    expect(out.baselineWindow).toEqual({
      from: "2025-10-01",
      to: "2026-09-30",
    });
    const row = out.baseline.find((entry) => entry.key === regular.shortcode);
    expect(row).toMatchObject({
      irregular: false,
      activeMonths: 6,
      trailingTotal: 600,
      monthly: 50,
    });
    expect(row?.ledgerFilter).toMatchObject({
      spendingCategory: regular.shortcode,
      includeSubSpendingCategories: "true",
      dateFrom: "2025-10-01",
      dateTo: "2026-09-30",
      future: "false",
    });
  });

  it("carries Irregular categories at their mean and reconciles both modes", async () => {
    const { sparse, rare } = await fixture();
    const separate = await project6({ irregular: "separate" });
    const grouped = await project6({ irregular: "grouped" });
    const comparePair = (
      [aKey, aVal]: [string, number],
      [bKey, bVal]: [string, number],
    ) => (aKey === bKey ? aVal - bVal : aKey.localeCompare(bKey));
    expect(
      separate.baseline
        .filter((row) => row.irregular)
        .map((row): [string, number] => [row.key, row.monthly])
        .sort(comparePair),
    ).toEqual(
      (
        [
          [rare.shortcode, 4.17],
          [sparse.shortcode, 30],
        ] satisfies [string, number][]
      ).sort(comparePair),
    );
    expect(grouped.baseline.filter((row) => row.irregular)).toEqual([
      expect.objectContaining({
        key: "irregular",
        monthly: 34.17,
        trailingTotal: 410,
        activeMonths: 3,
        ledgerFilter: null,
      }),
    ]);
    expect(grouped.totals.baselineMonthly).toBe(84.17);
    expect(separate.totals).toEqual(grouped.totals);
    expect(grouped.months.map((month) => month.outflow)).toEqual(
      separate.months.map((month) => month.outflow),
    );
  });

  it("spreads envelopes, reports unscheduled and beyond-horizon remainders, and never double-counts committed", async () => {
    const { renovation, longRun, unscheduled, notStarted } = await fixture();
    const out = await project6();
    expect(out.months.map((month) => month.month)).toEqual([
      "2026-10",
      "2026-11",
      "2026-12",
      "2027-01",
      "2027-02",
      "2027-03",
    ]);
    // Only counted projects; Household, the covered child, the estimate-less
    // planning project, and not_started (toggle off) stay out.
    expect(out.envelopes.map((envelope) => envelope.id).sort()).toEqual(
      [renovation.shortcode, longRun.shortcode].sort(),
    );
    const renovationEnvelope = out.envelopes.find(
      (envelope) => envelope.id === renovation.shortcode,
    );
    expect(renovationEnvelope).toMatchObject({
      estimate: 1000,
      actual: 500,
      committed: 200,
      remaining: 300,
      beyondHorizon: 0,
    });
    const amountFor = (id: string) =>
      out.months.map(
        (month) =>
          month.envelopes.find((entry) => entry.id === id)?.amount ?? 0,
      );
    expect(amountFor(renovation.shortcode)).toEqual([75, 75, 75, 75, 0, 0]);
    // $1,200 over 14 months: six in the horizon, the rest beyond it.
    expect(amountFor(longRun.shortcode)).toEqual([
      85.72, 85.72, 85.72, 85.72, 85.72, 85.72,
    ]);
    expect(out.totals.beyondHorizon).toBe(685.68);

    expect(out.unscheduled).toEqual([
      expect.objectContaining({
        id: unscheduled.shortcode,
        remaining: 400,
        endDate: null,
      }),
    ]);
    expect(out.totals.unscheduledTotal).toBe(400);

    // The committed $200 lands once, in December; the envelope already
    // excludes it. The overdue $80 lands now; the far row is past the horizon.
    expect(out.months.map((month) => month.committed)).toEqual([
      80, 0, 200, 0, 0, 0,
    ]);
    expect(out.months[0]?.committedOverdue).toBe(80);
    expect(out.totals.committedBeyondHorizon).toBe(999);

    const withNotStarted = await project6({ includeNotStarted: true });
    expect(withNotStarted.envelopes.map((envelope) => envelope.id)).toContain(
      notStarted.shortcode,
    );
  });

  it("draws an envelope down by net spend, so a refund restores remaining", async () => {
    const refunded = await projectRow("refunded", { costEstimate: 1000 });
    await spend("refunded purchase", 500, "2026-05-10", {
      projectId: refunded.id,
    });
    await spend("refunded credit", -200, "2026-06-10", {
      projectId: refunded.id,
    });
    const out = await project6();
    expect(out.unscheduled).toEqual([
      expect.objectContaining({ id: refunded.shortcode, remaining: 700 }),
    ]);
  });

  it("expands once and monthly scenarios within the horizon and nets them", async () => {
    await fixture();
    const out = await project6({
      scenarios: [
        {
          label: "Synthetic one-off",
          date: "2026-11-03",
          amount: 500,
          direction: "outflow",
          recurrence: "once",
        },
        {
          label: "Synthetic stipend",
          date: "2026-09-01",
          until: "2027-01-15",
          amount: 1000,
          direction: "inflow",
          recurrence: "monthly",
        },
        {
          label: "Synthetic past",
          date: "2026-01-01",
          amount: 700,
          direction: "outflow",
          recurrence: "once",
        },
      ],
    });
    expect(out.months.map((month) => month.scenarioInflow)).toEqual([
      1000, 1000, 1000, 1000, 0, 0,
    ]);
    expect(out.months.map((month) => month.scenarioOutflow)).toEqual([
      0, 500, 0, 0, 0, 0,
    ]);
    // 84.17 baseline + 75 + 85.72 envelopes + 80 overdue committed.
    expect(out.months[0]).toMatchObject({ outflow: 324.89, net: 675.11 });
    expect(out.totals).toMatchObject({
      horizonOutflow: 2099.34,
      horizonInflow: 4000,
      netAfterScenarios: 1900.66,
    });
  });

  it("narrows the baseline to root categories and refuses a non-root code", async () => {
    const { sparse } = await fixture();
    const out = await project6({
      irregular: "separate",
      categoryIds: [sparse.shortcode],
    });
    expect(out.baseline.map((row) => row.key)).toEqual([sparse.shortcode]);
    const child = await insertWithShortcode(ctx.db, "spendingCategory", {
      name: "Synthetic non-root",
      parentId: sparse.id,
    });
    await expect(project6({ categoryIds: [child.shortcode] })).rejects.toThrow(
      /Not a live root Spending Category/u,
    );
  });
});
