import {
  expenseShortcode,
  purchaseShortcode,
} from "@cubby/schemas/identifiers";
import { describe, expect, it } from "vite-plus/test";

import { checkLinkExpenses } from "./purchase-link-draft";

const exp = (code: string) => expenseShortcode.parse(code);
const pur = (code: string) => purchaseShortcode.parse(code);

describe("checkLinkExpenses", () => {
  const purchase = {
    id: pur("PUR-4K7M"),
    expenseTotal: 100,
    unpricedExpenseCount: 0,
  };
  const lines = [
    { id: exp("EXP-AAAA"), cost: 12.5, future: false, purchaseId: null },
    {
      id: exp("EXP-BBBB"),
      cost: 0.1,
      future: false,
      purchaseId: pur("PUR-ZZZZ"),
    },
    {
      id: exp("EXP-CCCC"),
      cost: 0.2,
      future: false,
      purchaseId: pur("PUR-ZZZZ"),
    },
    { id: exp("EXP-DDDD"), cost: null, future: false, purchaseId: null },
  ];

  it("refuses an empty selection without a total", () => {
    const result = checkLinkExpenses(purchase, lines, []);
    expect(result.expenseIds).toBeNull();
    expect(result.resultingTotal).toBeNull();
  });

  it("adds in whole cents, never floating point", () => {
    const result = checkLinkExpenses(purchase, lines, [
      exp("EXP-BBBB"),
      exp("EXP-CCCC"),
    ]);
    expect(result.selectedTotal).toBe(0.3);
    expect(result.resultingTotal).toBe(100.3);
  });

  it("reports unpriced expenses separately from the selected dollar total", () => {
    const result = checkLinkExpenses(purchase, lines, [
      exp("EXP-AAAA"),
      exp("EXP-DDDD"),
    ]);
    expect(result.selectedTotal).toBe(12.5);
    expect(result.note).toContain("1 without a cost");
  });

  it("adds nothing to the purchase's total for a planned expense", () => {
    const planned = {
      id: exp("EXP-EEEE"),
      cost: 40,
      future: true,
      purchaseId: null,
    };
    const result = checkLinkExpenses(
      purchase,
      [...lines, planned],
      [exp("EXP-AAAA"), planned.id],
    );
    expect(result.selectedTotal).toBe(52.5);
    expect(result.resultingTotal).toBe(112.5);
  });

  it("refuses an expense that is gone", () => {
    expect(
      checkLinkExpenses(purchase, lines, [exp("EXP-ZZZZ")]).expenseIds,
    ).toBeNull();
  });

  it("returns the ids once, in selection order", () => {
    const result = checkLinkExpenses(purchase, lines, [
      exp("EXP-BBBB"),
      exp("EXP-AAAA"),
      exp("EXP-BBBB"),
    ]);
    expect(result.expenseIds).toEqual([exp("EXP-BBBB"), exp("EXP-AAAA")]);
    expect(result.selectedCount).toBe(2);
  });
});
