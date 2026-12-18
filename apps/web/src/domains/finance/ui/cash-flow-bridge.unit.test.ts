import { describe, expect, it } from "vite-plus/test";

import { waterfallBars } from "~/ui/data-ink/comparison-options";

import { cashFlowBridge } from "./cash-flow-chart";

describe("cash flow bridge", () => {
  it("steps from scenario inflow through each outflow group to the net", () => {
    const steps = cashFlowBridge(
      {
        "baseline:regular": 1200,
        "baseline:irregular": 300,
        "envelope:p1": 400,
        "envelope:other": 100,
        committed: 250,
        committedCredit: -50,
        scenarioOutflow: 80,
        // Chart values plot inflow below zero; the bridge reads the source.
        scenarioInflow: -3000,
      },
      3000,
    );
    expect(steps.map((s) => [s.label, s.value])).toEqual([
      ["Scenario inflow", 3000],
      ["Baseline", -1500],
      ["Projects", -500],
      ["Committed", -200],
      ["Scenario outflow", -80],
      ["Net", 0],
    ]);
    expect(waterfallBars(steps).at(-1)?.end).toBe(720);
  });

  it("leaves empty groups out and draws nothing for an empty month", () => {
    expect(cashFlowBridge({ "baseline:regular": 0 }, 0)).toEqual([]);
    expect(cashFlowBridge({ "baseline:regular": 90 }, 0)).toHaveLength(2);
  });
});
