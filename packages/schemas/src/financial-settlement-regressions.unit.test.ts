import { describe, expect, it } from "vite-plus/test";
import {
  financialTransactionCreateInput,
  financialTransactionUpdateData,
} from "./financial-transaction";
import { tiedTopSettlementCandidates } from "./purchase";

const transaction = {
  accountId: "FAC-2345",
  kind: "purchase",
  status: "posted",
  postedDate: "2026-07-02",
  amount: 0.3,
  allocations: [{ purchaseId: "PUR-2345", amount: 0.3 }],
};

describe("financial transaction validation", () => {
  it("reports a malformed posted date through safeParse", () => {
    const result = financialTransactionCreateInput.safeParse({
      ...transaction,
      postedDate: "bad",
    });
    expect(result.error?.issues.map(({ path }) => path)).toContainEqual([
      "postedDate",
    ]);
  });

  it.each([1.001, 0.1 + 0.2, 2e12])(
    "reports invalid allocation amount %s at its field",
    (amount) => {
      const result = financialTransactionCreateInput.safeParse({
        ...transaction,
        allocations: [{ ...transaction.allocations[0], amount }],
      });
      expect(result.error?.issues.map(({ path }) => path)).toContainEqual([
        "allocations",
        0,
        "amount",
      ]);
    },
  );

  it.each([1.001, 0.1 + 0.2, 2e12])(
    "reports invalid transaction amount %s at its field",
    (amount) => {
      const result = financialTransactionCreateInput.safeParse({
        ...transaction,
        amount,
      });
      expect(result.error?.issues.map(({ path }) => path)).toContainEqual([
        "amount",
      ]);
      expect(financialTransactionUpdateData.safeParse({ amount }).success).toBe(
        false,
      );
    },
  );

  it("accepts exact decimal amounts and compares allocations in cents", () => {
    const amount = 10_000_000.03;
    expect(
      financialTransactionCreateInput.safeParse({
        ...transaction,
        purchaseId: "PUR-2345",
        amount,
        allocations: [{ purchaseId: "PUR-2345", amount }],
      }).success,
    ).toBe(true);
    const result = financialTransactionCreateInput.safeParse({
      ...transaction,
      amount,
    });
    expect(result.error?.issues).toEqual([
      expect.objectContaining({
        path: ["allocations"],
        message:
          "Allocations must sum to the transaction amount: got 0.30, expected 10000000.03.",
      }),
    ]);
  });
});

it("reports a top-tier tie when all settlement candidates have conflicts", () => {
  const exact = {
    exactAmount: true,
    nearAmount: false,
    merchantMatches: true,
    conflicts: ["party"] as const,
  };
  const ranked = [
    { ...exact, id: "a" },
    { ...exact, id: "b", conflicts: ["tender"] as const },
    { ...exact, id: "c", merchantMatches: false },
  ];
  expect(tiedTopSettlementCandidates(ranked).map(({ id }) => id)).toEqual([
    "a",
    "b",
  ]);
});

it("ranks a one-cent near miss above an FX-band match when both conflict", () => {
  const near = {
    exactAmount: false,
    nearAmount: true,
    fxBandMatch: false,
    merchantMatches: false,
    conflicts: ["party"] as const,
  };
  const fx = {
    ...near,
    id: "fx",
    nearAmount: false,
    fxBandMatch: true,
    merchantMatches: true,
  };
  const firstNear = { ...near, id: "a" };
  const secondNear = { ...near, id: "b" };
  expect(tiedTopSettlementCandidates([fx, firstNear])).toEqual([]);
  expect(tiedTopSettlementCandidates([fx, firstNear, secondNear])).toEqual([
    firstNear,
    secondNear,
  ]);
});
