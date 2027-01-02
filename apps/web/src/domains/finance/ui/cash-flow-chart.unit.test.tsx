import type { CashFlowProjectionOut } from "@cubby/schemas/cash-flow";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vite-plus/test";

import * as echart from "~/ui/data-ink/echarts";

import { CashFlowChart } from "./cash-flow-chart";

const emptyHistoryMonth = {
  month: "2026-05",
  recorded: 0,
  hasRecordedAmounts: false,
  hasUnpricedExpenses: false,
  ledgerFilter: {},
};

const projection: CashFlowProjectionOut = {
  currentMonth: "2026-06",
  baselineWindow: { from: "2025-06-01", to: "2026-05-31" },
  irregular: "grouped",
  baseline: [
    {
      key: "uncategorized",
      label: "Baseline spend",
      emoji: null,
      irregular: false,
      activeMonths: 12,
      trailingTotal: 14400,
      monthly: 1200,
      ledgerFilter: null,
    },
  ],
  history: {
    months: [],
    minimum: emptyHistoryMonth,
    maximum: emptyHistoryMonth,
    recordedMonths: 0,
    incompleteMonths: 0,
    recordedTotal: 0,
  },
  estimateCoverage: {
    projectsCovered: 0,
    projectsInScope: 0,
    excludedProjects: 0,
  },
  commitments: [],
  unavailableCommitmentMoves: [],
  envelopes: [],
  unscheduled: [],
  months: [
    {
      month: "2026-06",
      baseline: [{ key: "uncategorized", amount: 1200 }],
      envelopes: [],
      committed: -50,
      committedOverdue: 0,
      currentPlanOutflow: 1150,
      scenarioOutflow: 0,
      scenarioInflow: 3000,
      outflow: 1150,
      net: 1850,
    },
  ],
  totals: {
    baselineMonthly: 1200,
    currentPlanOutflow: 1150,
    committedInHorizon: -50,
    horizonOutflow: 1150,
    horizonInflow: 3000,
    unscheduledTotal: 0,
    upperEstimateExtra: 0,
    beyondHorizon: 0,
    committedBeyondHorizon: 0,
    netAfterScenarios: 1850,
  },
};

describe("CashFlowChart Rows view", () => {
  it("displays scenario inflow as positive and colors committed credits with positive expense polarity", () => {
    const spy = vi.spyOn(echart, "EChart").mockImplementation(() => <div />);
    try {
      render(<CashFlowChart data={projection} showNet onOpen={vi.fn()} />);

      fireEvent.click(screen.getByRole("button", { name: "Rows" }));

      const list = screen.getByRole("list", { name: "Cash flow segments" });
      const items = within(list).getAllByRole("listitem");

      const inflowRow = items.find((item) =>
        item.textContent?.includes("Scenario inflow"),
      );
      expect(inflowRow).toBeDefined();
      expect(inflowRow?.textContent).toContain("$3,000");
      expect(inflowRow?.textContent).not.toMatch(/[-−]\$3,000/u);

      const creditRow = items.find((item) =>
        item.textContent?.includes("Committed credits"),
      );
      expect(creditRow).toBeDefined();
      const creditValue = creditRow?.querySelector(".font-mono");
      expect(creditValue?.textContent).toMatch(/[-−]\$50/u);
      expect(creditValue?.className).toContain("text-positive");
      expect(creditValue?.className).not.toContain("text-destructive");
    } finally {
      spy.mockRestore();
    }
  });
});
