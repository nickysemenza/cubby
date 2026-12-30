import { describe, expect, it } from "vite-plus/test";

import { formatCurrency } from "~/lib/number-format";

import { expenseSummaryMetrics } from "./expense-summary-metrics";

const summary = { actual: 200, committed: 50, credits: 30, net: 220 };

const read = (...args: Parameters<typeof expenseSummaryMetrics>) =>
  expenseSummaryMetrics(...args).map(({ label, amount, tone }) => [
    label,
    amount === undefined ? undefined : formatCurrency(amount),
    tone,
  ]);

describe("expenseSummaryMetrics", () => {
  it("prints credits with a minus, so the parts add up to the net", () => {
    expect(read(summary, "ledger")).toEqual([
      ["Recorded charges", "$200", undefined],
      ["Committed", "$50", undefined],
      ["Credits", "−$30", "positive"],
      ["Net with commitments", "$220", undefined],
    ]);
    const [actual, committed, credits, net] = expenseSummaryMetrics(
      summary,
      "ledger",
    ).map(({ amount }) => amount ?? 0);
    expect(actual! + committed! + credits!).toBe(net);
  });

  it("leaves no credits as a plain zero", () => {
    const credits = expenseSummaryMetrics(
      { ...summary, credits: 0 },
      "ledger",
    )[2];
    expect(Object.is(credits?.amount, 0)).toBe(true);
    expect(credits?.tone).toBeUndefined();
  });

  it("keeps the allocation and project scope in the labels", () => {
    expect(read(summary, "allocation").map(([label]) => label)).toEqual([
      "Allocated recorded charges",
      "Allocated committed",
      "Allocated credits",
      "Allocated net with commitments",
    ]);
    expect(read(summary, "project").at(-1)?.[0]).toBe("Project net");
    expect(read(undefined, "ledger")[2]).toEqual([
      "Credits",
      undefined,
      undefined,
    ]);
  });
});
