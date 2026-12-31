import { describe, expect, it } from "vite-plus/test";

import { formatCurrency } from "~/lib/number-format";

import {
  expenseSummaryMetrics,
  unpricedExpensesText,
} from "./expense-summary-metrics";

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

  it("never reads wholly unpriced expenses as $0", () => {
    const none = { actual: 0, committed: 0, credits: 0, net: 0 };
    const unpriced = { ...none, count: 2, unpricedCount: 2 };
    for (const metric of expenseSummaryMetrics(unpriced, "ledger"))
      expect(metric).toMatchObject({ amount: undefined, missing: "Unpriced" });
    expect(unpricedExpensesText(unpriced)).toBe(
      "2 expenses without a recorded amount.",
    );
    // No matching expense at all is $0.
    expect(
      read({ ...none, count: 0, unpricedCount: 0 }, "ledger").map(
        ([, amount]) => amount,
      ),
    ).toEqual(["$0", "$0", "$0", "$0"]);
  });

  it("says what partly priced totals leave out", () => {
    const partly = { ...summary, count: 3, unpricedCount: 1 };
    expect(read(partly, "ledger")).toEqual(read(summary, "ledger"));
    expect(unpricedExpensesText(partly)).toBe(
      "1 expense without a recorded amount. Dollar totals reflect priced entries, including recorded credits.",
    );
    expect(unpricedExpensesText({ ...partly, unpricedCount: 0 })).toBeNull();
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
