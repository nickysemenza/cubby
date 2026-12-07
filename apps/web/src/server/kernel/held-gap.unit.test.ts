import { describe, expect, it } from "vitest";

import { writes } from "./define";
import { heldBaselineGap, heldBaselineHold } from "./held-gap";
import { fixtureAllocation, fixturePurchase } from "./testing/kernel.fixtures";

const purchase = writes(
  fixturePurchase,
  ["orderRef", "amountMinor", "merchant", "receiptId", "category"],
  { review: { money: ["amountMinor"], ownership: ["receiptId"] } },
);
const allocation = writes(
  fixtureAllocation,
  ["purchaseId", "expenseId", "amountMinor"],
  {
    review: { money: [], ownership: ["purchaseId"], moneyRecord: true },
  },
);
const PURCHASE = purchase.name;
const ALLOCATION = allocation.name;

const update = (table: string, to: Record<string, unknown>) => ({
  updates: [{ table, to }],
});

describe("held baseline review", () => {
  it("holds declared money columns as a settlement conflict", () => {
    expect(
      heldBaselineHold(update(PURCHASE, { amountMinor: 1200 }), [purchase]),
    ).toBe("settlement_conflict");
  });

  it("reads the declaration, not the column name", () => {
    // `amountMinor` is money on the purchase target but not declared on allocation.
    expect(
      heldBaselineHold(update(ALLOCATION, { amountMinor: 1200 }), [allocation]),
    ).toBeNull();
    expect(
      heldBaselineHold(update(PURCHASE, { merchant: "Synthetic Shop" }), [
        purchase,
      ]),
    ).toBeNull();
  });

  it("holds ownership changes as identity ambiguity after a member sweep", () => {
    const change = update(PURCHASE, { receiptId: "synthetic-receipt" });
    expect(heldBaselineHold(change, [purchase])).toBe("settlement_conflict");
    expect(heldBaselineHold({ ...change, memberSweep: true }, [purchase])).toBe(
      "identity_ambiguity",
    );
  });

  it("holds removal of a money record and ignores undeclared tables", () => {
    expect(
      heldBaselineHold({ removals: [{ table: ALLOCATION }] }, [allocation]),
    ).toBe("settlement_conflict");
    expect(
      heldBaselineHold({ removals: [{ table: PURCHASE }] }, [allocation]),
    ).toBeNull();
  });

  it("files undeclared rewrites as agent work", () => {
    const gap = heldBaselineGap(
      { kind: "purchaseEvent", key: "synthetic" },
      "hash",
      update(PURCHASE, { category: "Synthetic" }),
      [purchase],
    );
    expect(gap).toMatchObject({ workClass: "agent_work", actor: "agent" });
  });
});
