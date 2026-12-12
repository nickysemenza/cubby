import { describe, expect, it } from "vite-plus/test";
import {
  deleteEmptyPurchasesInput,
  MAX_SPLIT_EXPENSE_PARTS,
  RECONCILIATION_TOLERANCE,
  reconcilePurchase,
  splitExpenseDelta,
  splitExpenseInput,
  tiedTopSettlementCandidates,
} from "./purchase";

describe("purchase operation inputs", () => {
  it("requires a unique bounded delete-empty selection", () => {
    expect(
      deleteEmptyPurchasesInput.safeParse({ ids: ["PUR-6662"] }).success,
    ).toBe(true);
    expect(
      deleteEmptyPurchasesInput.safeParse({
        ids: ["PUR-6662", "PUR-6662"],
      }).success,
    ).toBe(false);
  });

  it("distinguishes inherited, replaced, and cleared split notes", () => {
    const parsed = splitExpenseInput.parse({
      expenseId: "EXP-6662",
      parts: [
        {
          name: "inherit",
          cost: 1,
          costType: "materials",
          trade: "other",
        },
        {
          name: "replace",
          cost: 1,
          costType: "materials",
          trade: "other",
          notes: "line evidence",
        },
        {
          name: "clear",
          cost: 1,
          costType: "materials",
          trade: "other",
          notes: null,
        },
      ],
    });

    expect(parsed.parts.map((part) => part.notes)).toEqual([
      undefined,
      "line evidence",
      null,
    ]);
  });

  it("bounds a split to 100 replacement expenses", () => {
    const part = {
      name: "part",
      cost: 1,
      costType: "materials" as const,
      trade: "other" as const,
    };
    expect(
      splitExpenseInput.safeParse({
        expenseId: "EXP-6662",
        parts: Array.from({ length: MAX_SPLIT_EXPENSE_PARTS }, () => part),
      }).success,
    ).toBe(true);
    expect(
      splitExpenseInput.safeParse({
        expenseId: "EXP-6662",
        parts: Array.from({ length: MAX_SPLIT_EXPENSE_PARTS + 1 }, () => part),
      }).success,
    ).toBe(false);
  });
});

describe("reconcilePurchase", () => {
  it('is "unknown" when no statedTotal has been recorded', () => {
    expect(reconcilePurchase({ statedTotal: null, expenseTotal: 0 })).toBe(
      "unknown",
    );
    expect(reconcilePurchase({ statedTotal: null, expenseTotal: 149.99 })).toBe(
      "unknown",
    );
    expect(reconcilePurchase({ statedTotal: 0, expenseTotal: 0 })).toBe(
      "match",
    );
  });

  it('is "unknown" when the purchase has no expense lines to compare', () => {
    // A purchase created from paperwork alone reported `mismatch` — and, being
    // the only defect-kind purchase check, `dataQuality.status: "defect"` —
    // before anyone had booked a single line. `empty_expenses` covers it.
    expect(
      reconcilePurchase({
        statedTotal: 25,
        expenseTotal: 0,
        expenseCount: 0,
      }),
    ).toBe("unknown");
    expect(
      reconcilePurchase({
        statedTotal: 25,
        expenseTotal: 20,
        expenseCount: 1,
      }),
    ).toBe("mismatch");
    expect(
      reconcilePurchase({ statedTotal: 0, expenseTotal: 0, expenseCount: 0 }),
    ).toBe("match");
    expect(reconcilePurchase({ statedTotal: 25, expenseTotal: 0 })).toBe(
      "mismatch",
    );
  });

  it("matches an exact agreement and flags a real disagreement", () => {
    expect(reconcilePurchase({ statedTotal: 2516, expenseTotal: 2516 })).toBe(
      "match",
    );
    expect(reconcilePurchase({ statedTotal: 2516, expenseTotal: 2400 })).toBe(
      "mismatch",
    );
    expect(reconcilePurchase({ statedTotal: 2400, expenseTotal: 2516 })).toBe(
      "mismatch",
    );
  });

  it("recognizes only fully-priced negative differences explained by posted refunds", () => {
    expect(
      reconcilePurchase({
        statedTotal: 326.36,
        expenseTotal: 199.26,
        unpricedExpenseCount: 0,
        postedRefundTotal: -127.1,
      }),
    ).toBe("refund_adjusted");
    expect(
      reconcilePurchase({
        statedTotal: 326.36,
        expenseTotal: 199.26,
        unpricedExpenseCount: 1,
        postedRefundTotal: -127.1,
      }),
    ).toBe("mismatch");
    expect(
      reconcilePurchase({
        statedTotal: 199.26,
        expenseTotal: 326.36,
        unpricedExpenseCount: 0,
        postedRefundTotal: 127.1,
      }),
    ).toBe("mismatch");
  });

  it("sums refund evidence before classification and compares in cents", () => {
    expect(
      reconcilePurchase({
        statedTotal: 100,
        expenseTotal: 79.99,
        postedRefundTotal: -10.005 + -10.005,
      }),
    ).toBe("refund_adjusted");
    expect(
      reconcilePurchase({
        statedTotal: 100,
        expenseTotal: 80,
        postedRefundTotal: 20,
      }),
    ).toBe("mismatch");
    expect(
      reconcilePurchase({
        statedTotal: 100,
        expenseTotal: 80,
        postedRefundTotal: -19.99,
      }),
    ).toBe("mismatch");
  });

  it("accepts an unposted full domestic refund of the discounted total", () => {
    // $120 item, -$20 receipt discount, and -$100 refund.
    const order = {
      statedTotal: 100,
      expenseTotal: 0,
      grossExpenseTotal: 100,
      refundExpenseCount: 1,
      postedSettlementTotal: 0,
    };
    expect(reconcilePurchase(order)).toBe("refund_adjusted");
    expect(reconcilePurchase({ ...order, grossExpenseTotal: 120 })).toBe(
      "mismatch",
    );
    expect(reconcilePurchase({ ...order, postedSettlementTotal: 100 })).toBe(
      "mismatch",
    );
    expect(reconcilePurchase({ ...order, unpricedExpenseCount: 1 })).toBe(
      "mismatch",
    );
    expect(
      reconcilePurchase({ ...order, expenseTotal: 80, refundExpenseCount: 0 }),
    ).toBe("mismatch");
  });

  it("absorbs sub-penny float drift and flags anything past the tolerance", () => {
    // Why the tolerance exists at all: summing float line costs rarely lands
    // exactly on the vendor's stated total.
    expect(
      reconcilePurchase({
        statedTotal: 100,
        expenseTotal: 100 - RECONCILIATION_TOLERANCE / 2,
      }),
    ).toBe("match");
    expect(
      reconcilePurchase({
        statedTotal: 100,
        expenseTotal: 100 + RECONCILIATION_TOLERANCE / 2,
      }),
    ).toBe("match");

    // The boundary IS inclusive, at every magnitude. This is only assertable
    // because `reconcilePurchase` compares in cents — the raw float difference
    // `Math.abs(100 - (100 - 0.01))` is 0.010000000000005116 and would fail a
    // plain `<= 0.01`, which used to make the verdict depend on magnitude. Both
    // cases below are a nominal one-cent gap and both must match.
    expect(Math.abs(100 - (100 - RECONCILIATION_TOLERANCE))).toBeGreaterThan(
      RECONCILIATION_TOLERANCE,
    );
    expect(
      reconcilePurchase({
        statedTotal: 100,
        expenseTotal: 100 - RECONCILIATION_TOLERANCE,
      }),
    ).toBe("match");
    expect(
      reconcilePurchase({ statedTotal: 431.24, expenseTotal: 431.23 }),
    ).toBe("match");

    expect(reconcilePurchase({ statedTotal: 100, expenseTotal: 99.97 })).toBe(
      "mismatch",
    );
  });
});

/**
 * The MCP `finance.split_with_delta` arithmetic: `originalCost`/`partsSum`/`delta`. This
 * pure helper describes any inputs; the priced write path separately requires
 * a zero delta before replacing the original Expense.
 */
describe("splitExpenseDelta", () => {
  it("is zero when the parts sum exactly to the original", () => {
    expect(splitExpenseDelta(100, [60, 40])).toEqual({
      originalCost: 100,
      partsSum: 100,
      delta: 0,
    });
  });

  it("reports a positive delta when parts overshoot and negative when they undershoot", () => {
    expect(splitExpenseDelta(100, [70, 40])).toEqual({
      originalCost: 100,
      partsSum: 110,
      delta: 10,
    });
    expect(splitExpenseDelta(100, [50, 30])).toEqual({
      originalCost: 100,
      partsSum: 80,
      delta: -20,
    });
  });

  it("is null only when there is no original cost to compare against", () => {
    expect(splitExpenseDelta(null, [50, 50])).toEqual({
      originalCost: null,
      partsSum: 100,
      delta: null,
    });
  });

  it("compares in cents, not floats", () => {
    // Math.abs(0.1 + 0.2 - 0.3) !== 0 in plain float arithmetic; a cents-based
    // comparison must still call this an exact match.
    const result = splitExpenseDelta(0.3, [0.1, 0.2]);
    expect(result.delta).toBe(0);
    expect(result.partsSum).toBe(0.3);

    // A genuine one-cent gap must still register, at a magnitude where a raw
    // float subtraction (`326.36 - 326.35`) misses it (`0.009999999999990905`).
    expect(splitExpenseDelta(326.36, [200, 126.35]).delta).toBeCloseTo(
      -0.01,
      10,
    );
  });
});

describe("tiedTopSettlementCandidates", () => {
  const row = (id: string, exactAmount: boolean, merchantMatches: boolean) => ({
    id,
    exactAmount,
    nearAmount: false,
    merchantMatches,
    conflicts: [],
  });

  it("returns only the candidates sharing the top tier", () => {
    const tied = tiedTopSettlementCandidates([
      row("a", true, true),
      row("b", true, true),
      row("c", true, false),
      row("d", false, true),
    ]);
    expect(tied.map((c) => c.id)).toEqual(["a", "b"]);
  });

  it("is empty when the top tier holds a single candidate", () => {
    expect(
      tiedTopSettlementCandidates([
        row("a", true, true),
        row("b", true, false),
      ]),
    ).toEqual([]);
  });

  it("is empty for no candidates or one", () => {
    expect(tiedTopSettlementCandidates([])).toEqual([]);
    expect(tiedTopSettlementCandidates([row("a", false, true)])).toEqual([]);
  });

  it("ties a lower tier when it is the best present, regardless of order", () => {
    const tied = tiedTopSettlementCandidates([
      row("a", false, false),
      row("b", false, true),
      row("c", false, true),
    ]);
    expect(tied.map((c) => c.id)).toEqual(["b", "c"]);
  });
});

describe("reconcilePurchase in a foreign source currency", () => {
  // A synthetic €563.50 invoice booked as two EUR lines plus a USD-native
  // $23.33 transfer fee that carries no source cost.
  const eur = {
    statedTotal: 655.18,
    expenseTotal: 631.85 + 23.33,
    expenseCount: 3,
    unpricedExpenseCount: 0,
    sourceCurrency: "EUR",
    sourceStatedTotalMinor: 56_350,
    sourceExpenseTotalMinor: 56_350,
    sourceExpenseCount: 2,
    sourceUnpricedExpenseCount: 0,
  };

  it("matches the source lines against the source total, ignoring a USD-native fee", () => {
    expect(reconcilePurchase(eur)).toBe("match");
    // The USD figures alone would not reconcile; the source comparison decides.
    expect(reconcilePurchase({ ...eur, statedTotal: 600 })).toBe("match");
  });

  it("tolerates one cent of the source currency, no more", () => {
    expect(reconcilePurchase({ ...eur, sourceExpenseTotalMinor: 56_351 })).toBe(
      "match",
    );
    expect(reconcilePurchase({ ...eur, sourceExpenseTotalMinor: 56_348 })).toBe(
      "mismatch",
    );
  });

  it("matches JPY to the yen and flags a one-yen gap", () => {
    const jpy = {
      ...eur,
      sourceCurrency: "JPY",
      sourceStatedTotalMinor: 12_800,
      sourceExpenseTotalMinor: 12_800,
    };
    expect(reconcilePurchase(jpy)).toBe("match");
    expect(reconcilePurchase({ ...jpy, sourceExpenseTotalMinor: 12_799 })).toBe(
      "mismatch",
    );
  });

  it('is "unknown" when no line carries a source amount yet', () => {
    expect(
      reconcilePurchase({
        ...eur,
        sourceExpenseTotalMinor: 0,
        sourceExpenseCount: 0,
      }),
    ).toBe("unknown");
  });

  it("keeps a USD refund explanation for a foreign mismatch", () => {
    expect(
      reconcilePurchase({
        ...eur,
        statedTotal: 655.18,
        expenseTotal: 600,
        sourceExpenseTotalMinor: 50_000,
        postedRefundTotal: -55.18,
      }),
    ).toBe("refund_adjusted");
  });
});

describe("reconcilePurchase with foreign refunds and discounts", () => {
  const order = {
    statedTotal: 110,
    expenseTotal: 70.5,
    chargeUsdNativeFeeTotal: 4.5,
    postedRefundTotal: -44,
    sourceCurrency: "EUR",
    sourceStatedTotalMinor: 10_000,
    sourceExpenseTotalMinor: 6_000,
    sourceGrossExpenseTotalMinor: 10_000,
    sourceExpenseCount: 2,
    refundExpenseCount: 1,
  };

  it("subtracts the USD-native transfer fee from the USD refund comparison", () => {
    expect(reconcilePurchase(order)).toBe("refund_adjusted");
    expect(reconcilePurchase({ ...order, postedRefundTotal: -39.5 })).toBe(
      "mismatch",
    );
  });

  it("keeps a USD-native refund fee in the net USD refund comparison", () => {
    // $110 principal, -$110 refund, $6 USD refund fee, $4.50 USD transfer fee.
    const refund = {
      ...order,
      sourceExpenseTotalMinor: 0,
      expenseTotal: 10.5,
      postedRefundTotal: -104,
    };
    expect(reconcilePurchase(refund)).toBe("refund_adjusted");
    expect(reconcilePurchase({ ...refund, postedRefundTotal: -110 })).toBe(
      "mismatch",
    );
  });

  it("accepts a posted refund net of a source-currency kiosk fee", () => {
    // €100 charge, -€100 return, €6 refund fee. The provider posts -$103.40.
    const refund = {
      ...order,
      sourceExpenseTotalMinor: 600,
      sourceExpenseCount: 3,
      expenseTotal: 11.1,
      postedRefundTotal: -103.4,
    };
    expect(reconcilePurchase(refund)).toBe("refund_adjusted");
    expect(
      reconcilePurchase({
        ...refund,
        postedRefundTotal: 0,
        postedSettlementTotal: 0,
      }),
    ).toBe("mismatch");
  });

  it("accepts an unposted full refund after a source-currency receipt discount", () => {
    // €120 item, -€20 receipt discount, -€100 refund.
    expect(
      reconcilePurchase({
        ...order,
        sourceExpenseTotalMinor: 0,
        sourceExpenseCount: 3,
        expenseTotal: 4.5,
        postedRefundTotal: 0,
        postedSettlementTotal: 0,
      }),
    ).toBe("refund_adjusted");
  });

  it("rejects an unpriced line and a double-applied receipt discount", () => {
    expect(reconcilePurchase({ ...order, unpricedExpenseCount: 1 })).toBe(
      "mismatch",
    );
    expect(reconcilePurchase({ ...order, sourceUnpricedExpenseCount: 1 })).toBe(
      "mismatch",
    );
    expect(
      reconcilePurchase({
        ...order,
        sourceExpenseTotalMinor: 8_000,
        sourceGrossExpenseTotalMinor: 8_000,
        expenseTotal: 92.5,
        postedRefundTotal: 0,
        postedSettlementTotal: 0,
        refundExpenseCount: 0,
      }),
    ).toBe("mismatch");
  });
});
