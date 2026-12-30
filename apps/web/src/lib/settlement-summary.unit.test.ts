import type { FinancialReconciliationSummary } from "@cubby/schemas/financial-reconciliation";
import { expect, it } from "vite-plus/test";

import { settlementSummary } from "./settlement-summary";

const settlement = (
  fields: Partial<FinancialReconciliationSummary>,
): FinancialReconciliationSummary => ({
  status: "partly_settled",
  transactionCount: 1,
  postedTransactionCount: 1,
  outstandingTransactionCount: 0,
  postedTotal: 60,
  projectedTotal: 60,
  expectedRemainder: 40,
  postedRefundTotal: 0,
  delta: null,
  ...fields,
});
const figures = (fields: Partial<FinancialReconciliationSummary>) =>
  settlementSummary(settlement(fields)).figures.map((figure) => [
    figure.label,
    figure.amount ?? ("text" in figure ? figure.text : null),
  ]);

it("names a remainder by its direction and prints it without a sign", () => {
  expect(figures({})).toEqual([
    ["Posted", 60],
    ["Still to settle", 40],
  ]);
  expect(figures({ expectedRemainder: -5 })).toEqual([
    ["Posted", 60],
    ["Over the expenses", 5],
  ]);
  expect(figures({ expectedRemainder: null })).toEqual([
    ["Posted", 60],
    ["Still to settle", "An expense has no price yet"],
  ]);
});

it("keeps a refund negative and adds pending money only when it differs", () => {
  expect(
    figures({ postedTotal: -20, projectedTotal: -45, expectedRemainder: 0 }),
  ).toEqual([
    ["Posted", -20],
    ["Including pending", -45],
  ]);
});

it("says a mismatch once, in words", () => {
  const short = settlementSummary(
    settlement({ status: "mismatch", delta: -40 }),
  );
  expect(short.mismatch).toBe(
    "The linked bank transactions come to $40 less than the expenses. Check for a missing expense, payment or refund.",
  );
  expect(short.figures.map(({ label }) => label)).toEqual(["Posted"]);
  expect(
    settlementSummary(settlement({ status: "mismatch", delta: 5 })).mismatch,
  ).toContain("$5 more than the expenses");
});

it("says how much of the remainder the bank still holds", () => {
  expect(
    settlementSummary(settlement({ pendingShipmentAmount: 15 })).notes[0],
  ).toBe("$15 of the amount still to settle is pending at the bank.");
});
