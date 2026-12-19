import type { HouseholdContributionLedgerOut } from "@cubby/schemas/household-contribution";
import type { PlotQueryOutput, PlotSeriesOut } from "@cubby/schemas/plot";
import { testShortcode } from "@cubby/schemas/testing";
import { describe, expect, it } from "vite-plus/test";

import { groupContributionGaps } from "./contribution-gap-summary";
import {
  accountingChecks,
  buildContributionTakeaway,
  formatSignedPosition,
} from "./household-contribution-ledger";
import {
  buildSpendingParties,
  describeAttributionScope,
} from "./spending-attribution-bar";
import {
  summarizeDailyExtremes,
  summarizeSpendingTakeaway,
} from "./spending-insights";
import { parsePartySearch, serializePartySearch } from "./spending-search";

const SYNTHETIC_LEDGER: HouseholdContributionLedgerOut = {
  since: "2030-01-01",
  asOf: "2030-03-31",
  parties: [
    {
      party: {
        id: testShortcode("ledgerParty", "LPY-A234"),
        kind: "member",
        name: "Alex",
      },
      consumed: 400,
      initiallyOutlaid: 550,
      transfersSent: 25,
      transfersReceived: 50,
      internalMoves: { count: 1, amount: 100 },
      netContribution: 525,
      position: 125,
    },
    {
      party: {
        id: testShortcode("ledgerParty", "LPY-B234"),
        kind: "member",
        name: "Blair",
      },
      consumed: 400,
      initiallyOutlaid: 250,
      transfersSent: 50,
      transfersReceived: 25,
      internalMoves: { count: 0, amount: 0 },
      netContribution: 275,
      position: -125,
    },
  ],
  unattributed: { consumption: 50, funding: 50 },
  checks: {
    expenseTotal: 850,
    fundedExpenseTotal: 850,
    consumedTotal: 800,
    fundedTotal: 800,
    transferNet: 0,
    positionNet: 0,
  },
  gaps: [
    {
      code: "beneficiary_assumed_household",
      amount: 1200,
      count: 14,
      targetIds: [],
    },
    {
      code: "missing_funders",
      amount: 19.99,
      targetIds: [testShortcode("expense", "EXP-2A3B")],
    },
    {
      code: "missing_funders",
      amount: 30.01,
      targetIds: [testShortcode("expense", "EXP-4C5D")],
    },
    {
      code: "unpriced_expense",
      targetIds: [testShortcode("expense", "EXP-6E7F")],
    },
  ],
  gapsTruncated: false,
};

describe("contributions reporting helpers", () => {
  it("formats signed positions with explicit signs and exact cents", () => {
    expect(formatSignedPosition(125)).toBe("+$125.00");
    expect(formatSignedPosition(-125.5)).toBe("−$125.50");
    expect(formatSignedPosition(0)).toBe("$0.00");
  });

  it("distinguishes passing accounting invariants from unattributed amounts", () => {
    const checks = accountingChecks(SYNTHETIC_LEDGER);
    expect(checks).toHaveLength(4);
    expect(checks.every((check) => check.ok)).toBe(true);
  });

  it("summarizes party positions in a one-line takeaway", () => {
    expect(buildContributionTakeaway(SYNTHETIC_LEDGER)).toContain(
      "Alex is +$125.00 ahead, Blair is −$125.00 behind",
    );
    const balanced: HouseholdContributionLedgerOut = {
      ...SYNTHETIC_LEDGER,
      parties: SYNTHETIC_LEDGER.parties.map((p) => ({ ...p, position: 0 })),
    };
    expect(buildContributionTakeaway(balanced)).toContain(
      "all positions are settled at $0",
    );
    const sharedPot: HouseholdContributionLedgerOut = {
      ...SYNTHETIC_LEDGER,
      parties: [
        {
          ...SYNTHETIC_LEDGER.parties[0]!,
          position: 600,
        },
        {
          ...SYNTHETIC_LEDGER.parties[1]!,
          position: 400,
        },
        {
          party: {
            id: testShortcode("ledgerParty", "LPY-H234"),
            kind: "household",
            name: "Household",
          },
          consumed: 700,
          initiallyOutlaid: 100,
          transfersSent: 0,
          transfersReceived: 400,
          internalMoves: { count: 0, amount: 0 },
          netContribution: -300,
          position: -1000,
        },
      ],
    };
    const sharedLine = buildContributionTakeaway(sharedPot);
    expect(sharedLine).toContain("Alex 60% · Blair 40% of shared funding");
    expect(sharedLine).toContain("$200 apart");
    expect(sharedLine).not.toContain("Household is");
  });

  it("groups reconciliation gaps by reason, sums exact cents, and orders actionable first", () => {
    const groups = groupContributionGaps(SYNTHETIC_LEDGER.gaps);
    expect(groups.map((g) => g.code)).toEqual([
      "missing_funders",
      "unpriced_expense",
      "beneficiary_assumed_household",
    ]);
    expect(groups[0]).toMatchObject({
      code: "missing_funders",
      actionable: true,
      recordCount: 2,
      totalAmount: 50,
      hasExpandableRecords: true,
    });
    expect(groups[1]).toMatchObject({
      code: "unpriced_expense",
      actionable: true,
      recordCount: 1,
      totalAmount: undefined,
      hasExpandableRecords: true,
    });
    expect(groups[2]).toMatchObject({
      code: "beneficiary_assumed_household",
      actionable: false,
      recordCount: 14,
      totalAmount: 1200,
      hasExpandableRecords: false,
    });
  });

  it("keeps linkable one-sided transfers actionable while aggregating single-account transfers as status", () => {
    const groups = groupContributionGaps([
      {
        code: "transfer_evidence_single_account",
        amount: 600,
        count: 3,
        targetIds: [],
      },
      {
        code: "transfer_evidence_one_sided",
        amount: 250,
        targetIds: [testShortcode("ledgerTransfer", "LTR-2A3B")],
        date: "2030-03-10",
      },
    ]);
    expect(groups.map((g) => g.code)).toEqual([
      "transfer_evidence_one_sided",
      "transfer_evidence_single_account",
    ]);
    expect(groups[0]).toMatchObject({
      code: "transfer_evidence_one_sided",
      actionable: true,
      recordCount: 1,
      totalAmount: 250,
      hasExpandableRecords: true,
    });
    expect(groups[1]).toMatchObject({
      code: "transfer_evidence_single_account",
      actionable: false,
      recordCount: 3,
      totalAmount: 600,
      hasExpandableRecords: false,
    });
  });
});

describe("spending reporting helpers", () => {
  it("extracts daily pace, peak spend days, and credit days without inferring missing days", () => {
    const daily: PlotQueryOutput = {
      warnings: [],
      dateFrom: "2030-03-01",
      dateTo: "2030-03-05",
      granularity: "day",
      compare: "none",
      compareRange: null,
      buckets: [
        {
          key: "2030-03-01",
          label: "Mar 1",
          start: "2030-03-01",
          end: "2030-03-01",
          isPartial: false,
        },
        {
          key: "2030-03-02",
          label: "Mar 2",
          start: "2030-03-02",
          end: "2030-03-02",
          isPartial: false,
        },
        {
          key: "2030-03-03",
          label: "Mar 3",
          start: "2030-03-03",
          end: "2030-03-03",
          isPartial: false,
        },
        {
          key: "2030-03-04",
          label: "Mar 4",
          start: "2030-03-04",
          end: "2030-03-04",
          isPartial: false,
        },
        {
          key: "2030-03-05",
          label: "Mar 5",
          start: "2030-03-05",
          end: "2030-03-05",
          isPartial: true,
        },
      ],
      series: [
        {
          id: "day",
          requestId: "day",
          metric: "expense.spending_net",
          label: "Net spend",
          unit: "currency_cents",
          aggregation: "sum",
          role: "rollup",
          missingPolicy: "zero",
          rank: 0,
          additive: true,
          countNoun: ["expense", "expenses"],
          semanticTone: null,
          breakdownLabel: null,
          emoji: null,
          breakdownKey: null,
          values: [5000, null, -12000, 45000, 10000],
          total: 48000,
          compareValues: null,
          compareTotal: null,
          count: 4,
          drill: null,
          meta: {},
        },
      ],
    };

    const summary = summarizeDailyExtremes(daily);
    expect(summary.observedDays).toBe(4);
    expect(summary.totalDays).toBe(5);
    expect(summary.meanDailyCents).toBe(12000);
    expect(summary.hasPartialLast).toBe(true);
    expect(summary.peakDays.map((d) => d.date)).toEqual([
      "2030-03-04",
      "2030-03-05",
      "2030-03-01",
    ]);
    expect(summary.creditDays.map((d) => [d.date, d.cents])).toEqual([
      ["2030-03-03", -12000],
    ]);
  });

  it("summarizes spending takeaway with comparison delta and top category share", () => {
    const totalSeries: PlotSeriesOut = {
      id: "cat:total",
      requestId: "cat",
      metric: "expense.spending_net",
      label: "Total",
      unit: "currency_cents",
      aggregation: "sum",
      role: "rollup",
      missingPolicy: "zero",
      rank: 0,
      additive: true,
      countNoun: ["expense", "expenses"],
      semanticTone: null,
      breakdownLabel: null,
      emoji: null,
      breakdownKey: null,
      values: [100000],
      total: 100000,
      compareValues: [80000],
      compareTotal: 80000,
      count: 12,
      drill: null,
      meta: {},
    };
    const categorySeries: PlotSeriesOut[] = [
      {
        ...totalSeries,
        id: "cat:groceries",
        label: "Groceries",
        role: "named",
        breakdownKey: "SPC-2A3B",
        total: 60000,
        values: [60000],
      },
    ];
    const line = summarizeSpendingTakeaway({
      totalSeries,
      categorySeries,
      positiveDenominator: 100000,
      compare: "previous_period",
    });
    expect(line).toContain("$1,000");
    expect(line).toContain("12 expenses");
    expect(line).toContain("vs prior period");
    expect(line).toContain("led by Groceries (60%)");
  });

  it("orders household then members, drops guests even with spend, and formats attribution scopes", () => {
    const parties = buildSpendingParties({
      roster: [
        { id: "LPY-B234", label: "Blair", kind: "member" },
        { id: "LPY-H234", label: "Household", kind: "household" },
        { id: "LPY-A234", label: "Alex", kind: "member" },
        { id: "LPY-G234", label: "Guest", kind: "guest" },
      ],
      partySeries: [
        {
          id: "party:LPY-H234",
          requestId: "party",
          metric: "expense.spending_net",
          label: "Household",
          unit: "currency_cents",
          aggregation: "sum",
          role: "named",
          missingPolicy: "zero",
          rank: 0,
          additive: true,
          countNoun: ["expense", "expenses"],
          semanticTone: null,
          breakdownLabel: "Household",
          emoji: null,
          breakdownKey: "LPY-H234",
          values: [50000],
          total: 50000,
          compareValues: null,
          compareTotal: null,
          count: 5,
          drill: null,
          meta: {},
        },
        {
          id: "party:LPY-G234",
          requestId: "party",
          metric: "expense.spending_net",
          label: "Guest",
          unit: "currency_cents",
          aggregation: "sum",
          role: "named",
          missingPolicy: "zero",
          rank: 1,
          additive: true,
          countNoun: ["expense", "expenses"],
          semanticTone: null,
          breakdownLabel: "Guest",
          emoji: null,
          breakdownKey: "LPY-G234",
          values: [12500],
          total: 12500,
          compareValues: null,
          compareTotal: null,
          count: 2,
          drill: null,
          meta: {},
        },
      ],
      effectiveHouseholdSplit: false,
    });
    expect(parties.map((p) => p.label)).toEqual(["Household", "Alex", "Blair"]);
    expect(
      describeAttributionScope({
        role: "beneficiary",
        selectedKeys: ["LPY-A234"],
        parties,
        effectiveHouseholdSplit: true,
      }),
    ).toBe("For Alex (incl. ½ Household)");
    expect(
      parsePartySearch(serializePartySearch(["LPY-A234", "LPY-H234"])),
    ).toEqual(["LPY-A234", "LPY-H234"]);
  });
});
