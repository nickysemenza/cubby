import {
  expenseShortcode,
  purchaseShortcode,
} from "@cubby/schemas/identifiers";
import { describe, expect, it } from "vitest";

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
    { id: exp("EXP-AAAA"), cost: 12.5, purchaseId: null },
    { id: exp("EXP-BBBB"), cost: 0.1, purchaseId: pur("PUR-ZZZZ") },
    { id: exp("EXP-CCCC"), cost: 0.2, purchaseId: pur("PUR-ZZZZ") },
    { id: exp("EXP-DDDD"), cost: null, purchaseId: null },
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

  it("excludes unpriced expenses from the dollar total rather than treating them as $0", () => {
    const result = checkLinkExpenses(purchase, lines, [
      exp("EXP-AAAA"),
      exp("EXP-DDDD"),
    ]);
    expect(result.selectedTotal).toBe(12.5);
  });

  it("refuses an expense that is gone or already here", () => {
    expect(
      checkLinkExpenses(purchase, lines, [exp("EXP-ZZZZ")]).expenseIds,
    ).toBeNull();
    const here = checkLinkExpenses(
      purchase,
      [{ id: exp("EXP-AAAA"), cost: 1, purchaseId: pur("PUR-4K7M") }],
      [exp("EXP-AAAA")],
    );
    expect(here.expenseIds).toBeNull();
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
