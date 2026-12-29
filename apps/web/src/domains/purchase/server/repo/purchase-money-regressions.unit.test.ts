import {
  purchaseShortcode,
  expenseShortcode,
} from "@cubby/schemas/identifiers";
import { describe, expect, it } from "vite-plus/test";

import { checkSettlementAllocationDraft } from "./purchase-settlement-allocation";
import {
  buildPurchaseSpendingEvents,
  type PurchaseSpendingLineInput,
} from "./purchase-spending-events";
import { checkSplitDraft, type SplitOriginal } from "./purchase-split-draft";

describe("Purchase money inputs and refund placement", () => {
  it.each(["0x10", "16.000000001", "1.6e1"])(
    "rejects non-cent decimal allocation %s",
    (amount) => {
      const result = checkSettlementAllocationDraft(
        [{ purchaseId: "PUR-2345", amount }],
        16,
        "purchase",
      );
      expect(result.allocations).toBeNull();
      expect(result.reason).toMatch(/decimal amount/);
    },
  );

  const foreignOriginal: SplitOriginal = {
    name: "Synthetic allocation",
    cost: 25,
    costType: "materials",
    trade: "other",
    spendingCategoryId: null,
    projectId: null,
    productId: null,
    productName: null,
    productQuantity: null,
    purchaseId: purchaseShortcode.parse("PUR-2345"),
    unitemized: true,
    hasAttribution: false,
    imported: false,
    purchaseSourceCurrency: "EUR",
  };

  it("validates source separators before converting amounts", () => {
    const split = (sourceCost: string) =>
      checkSplitDraft(foreignOriginal, {
        expenseId: expenseShortcode.parse("EXP-2345"),
        parts: [sourceCost, "12.50"].map((amount) => ({
          name: "Synthetic part",
          cost: "12.50",
          sourceCost: amount,
          costType: "materials",
          trade: "other",
          projectId: "",
          keepProduct: false,
          productQuantity: "",
        })),
      });
    expect(split("12,50")).toMatchObject({
      split: null,
      reason: expect.stringMatching(/EUR amount/),
    });
    expect(split("1,250.00").split?.parts[0]?.sourceCostMinor).toBe(125_000);
  });

  it("refuses an empty foreign split even when the source total is unknown", () => {
    expect(
      checkSplitDraft(foreignOriginal, {
        expenseId: expenseShortcode.parse("EXP-2345"),
        parts: [],
      }),
    ).toMatchObject({ split: null, reason: "A split needs at least 2 parts." });
  });

  const order = { date: "2026-01-01", statedTotal: 20 };
  const refund = (
    overrides: Partial<PurchaseSpendingLineInput>,
  ): PurchaseSpendingLineInput => ({
    id: "a",
    date: order.date,
    lineKind: "principal",
    cost: -10,
    future: false,
    claimDates: [],
    ...overrides,
  });

  it("reserves the exact date before matching a refund line with no date evidence", () => {
    const events = buildPurchaseSpendingEvents(
      order,
      [refund({}), refund({ id: "b", date: "2026-01-04" })],
      [
        {
          id: "first",
          kind: "refund",
          amount: -10,
          transactionDate: "2026-01-04",
          postedDate: null,
        },
        {
          id: "second",
          kind: "refund",
          amount: -10,
          transactionDate: "2026-01-05",
          postedDate: null,
        },
      ],
    );
    expect(
      events
        .filter((event) => event.occurrence === "refund")
        .map((event) => ({
          date: event.date,
          line: event.lines[0]?.line.id,
          settlement: event.lines[0]?.settlement?.id,
          ambiguities: event.ambiguities,
        })),
    ).toEqual([
      { date: "2026-01-04", line: "b", settlement: "first", ambiguities: [] },
      { date: "2026-01-05", line: "a", settlement: "second", ambiguities: [] },
    ]);
  });

  it("keeps a source-currency refund unknown until there is USD evidence", () => {
    const events = buildPurchaseSpendingEvents(
      { ...order, sourceCurrency: "EUR" },
      [
        refund({
          cost: null,
          sourceCurrency: "EUR",
          sourceCostMinor: -1_000,
          date: "2026-01-05",
        }),
      ],
      [],
    );
    expect(events.find((event) => event.occurrence === "refund")).toMatchObject(
      {
        date: "2026-01-05",
        amount: null,
        basis: "unknown",
        ledgerAmount: 0,
      },
    );
  });
});
