import { parseEntityId } from "@cubby/schemas/identifiers";
import { describe, expect, it } from "vitest";

import {
  arePurchasersCompatible,
  canInsertAllocationExpense,
  checkLumpReplacementConservation,
  isReplaceableBankLumpPurchase,
  matchBankTransactionToPurchases,
  matchOrderToExistingPurchases,
  planAdjustmentRefinement,
  planPurchaseEnrichment,
  type BankPurchaseMatchCandidate,
  type OrderPurchaseMatchCandidate,
} from "./reconcile-purchase-order";

const VENDOR_ID = parseEntityId(
  "vendor",
  "00000000-0000-4000-8000-000000001001",
);
const VENDOR_ACCOUNT_A = parseEntityId(
  "vendorAccount",
  "00000000-0000-4000-8000-000000001011",
);
const VENDOR_ACCOUNT_B = parseEntityId(
  "vendorAccount",
  "00000000-0000-4000-8000-000000001012",
);
const MEMBER_A = parseEntityId(
  "ledgerParty",
  "00000000-0000-4000-8000-000000002001",
);
const MEMBER_B = parseEntityId(
  "ledgerParty",
  "00000000-0000-4000-8000-000000002002",
);

describe("immutable accepted history guards", () => {
  it("never overwrites existing non-null orderId, statedTotal, or vendorAccountId", () => {
    const existing = {
      orderId: "ORD-9001",
      statedTotal: 1999n,
      vendorAccountId: VENDOR_ACCOUNT_A,
      date: "2026-04-01",
      purchaserOverrideId: MEMBER_A,
      sourceCurrency: null,
      sourceStatedTotalMinor: null,
    };

    expect(
      planPurchaseEnrichment(existing, {
        authority: "order",
        orderId: "ORD-DIFFERENT",
        statedTotal: 198n,
        vendorAccountId: VENDOR_ACCOUNT_B,
        date: "2026-04-02",
        purchaserOverrideId: MEMBER_B,
      }),
    ).toEqual({});

    expect(
      planPurchaseEnrichment(existing, {
        authority: "bank",
        orderId: null,
        statedTotal: null,
        vendorAccountId: null,
        date: "2026-04-02",
      }),
    ).toEqual({});
  });

  it("blocks bank authority from writing order fields while letting order authority fill missing ones", () => {
    const bareBankPurchase = {
      orderId: null,
      statedTotal: null,
      vendorAccountId: null,
      date: "2026-04-01",
      purchaserOverrideId: null,
      sourceCurrency: null,
      sourceStatedTotalMinor: null,
    };

    expect(
      planPurchaseEnrichment(bareBankPurchase, {
        authority: "bank",
        orderId: "SHOULD-NOT-WRITE",
        statedTotal: 5000n,
        vendorAccountId: VENDOR_ACCOUNT_A,
        purchaserOverrideId: MEMBER_A,
      }),
    ).toEqual({ purchaserOverrideId: MEMBER_A });

    expect(
      planPurchaseEnrichment(bareBankPurchase, {
        authority: "order",
        orderId: "Order #SYN-441",
        statedTotal: 5000n,
        vendorAccountId: VENDOR_ACCOUNT_A,
        purchaserOverrideId: MEMBER_A,
      }),
    ).toEqual({
      orderId: "SYN-441",
      statedTotal: 5000n,
      vendorAccountId: VENDOR_ACCOUNT_A,
      purchaserOverrideId: MEMBER_A,
    });
  });

  it("never permits inserting an allocation Expense onto a Purchase with live item_line Expenses", () => {
    expect(canInsertAllocationExpense([])).toBe(true);
    expect(canInsertAllocationExpense([{ lineBasis: "allocation" }])).toBe(
      true,
    );
    expect(canInsertAllocationExpense([{ lineBasis: "item_line" }])).toBe(
      false,
    );
    expect(
      canInsertAllocationExpense([
        { lineBasis: "item_line" },
        { lineBasis: "allocation" },
      ]),
    ).toBe(false);
  });
});

describe("lump replacement and money conservation", () => {
  const lump = {
    id: "00000000-0000-4000-8000-000000003001",
    cost: 6699n,
    lineBasis: "allocation",
    lineKind: "principal",
    economicRole: "vendor",
    productId: null,
    projectId: null,
  };

  it("allows replacing only a single un-edited bank lump Expense", () => {
    expect(isReplaceableBankLumpPurchase([lump], new Set())).toBe(true);
    expect(isReplaceableBankLumpPurchase([lump], new Set([lump.id]))).toBe(
      false,
    );
    expect(
      isReplaceableBankLumpPurchase(
        [{ ...lump, lineBasis: "item_line" }],
        new Set(),
      ),
    ).toBe(false);
    expect(
      isReplaceableBankLumpPurchase(
        [{ ...lump, productId: "00000000-0000-4000-8000-000000009001" }],
        new Set(),
      ),
    ).toBe(false);
    expect(isReplaceableBankLumpPurchase([lump, lump], new Set())).toBe(false);
  });

  it("conserves SUM(Expense.cost) === orderTotal === settled bank charge", () => {
    expect(
      checkLumpReplacementConservation({
        lumpCostMinor: 6699n,
        settledAllocationsMinor: 6699n,
        orderTotalMinor: 6699n,
        newLineAmountsMinor: [5500n, 499n, 700n],
      }),
    ).toEqual({ ok: true, totalMinor: 6699n });

    expect(
      checkLumpReplacementConservation({
        lumpCostMinor: 6699n,
        settledAllocationsMinor: 6699n,
        orderTotalMinor: 6899n,
        newLineAmountsMinor: [5700n, 499n, 700n],
      }),
    ).toEqual({
      ok: false,
      reason: "lines_sum_differs_from_lump_expense",
      expectedMinor: 6699n,
      actualMinor: 6899n,
    });

    expect(
      checkLumpReplacementConservation({
        lumpCostMinor: null,
        settledAllocationsMinor: 6699n,
        orderTotalMinor: 6899n,
        newLineAmountsMinor: [5700n, 499n, 700n],
      }),
    ).toEqual({
      ok: false,
      reason: "lines_sum_differs_from_settled_bank_charge",
      expectedMinor: 6699n,
      actualMinor: 6899n,
    });
  });
});

describe("matchBankTransactionToPurchases (bank-first convergence)", () => {
  const makePurchaseCandidate = (
    id: string,
    shortcode: string,
    overrides: Partial<BankPurchaseMatchCandidate> = {},
  ): BankPurchaseMatchCandidate => ({
    id,
    shortcode,
    vendorId: VENDOR_ID,
    date: "2026-05-01",
    statedTotal: 4200n,
    purchaserId: MEMBER_A,
    lifecycleDisposition: "active",
    direction: "buy",
    capacity: {
      lines: [
        {
          costMinor: 3800n,
          lineKind: "principal",
          future: false,
          economicRole: "vendor",
          bookingTransactionCode: null,
        },
        {
          costMinor: 400n,
          lineKind: "tax",
          future: false,
          economicRole: "vendor",
          bookingTransactionCode: null,
        },
      ],
      settlements: [],
    },
    previouslySettledSameDirectionMinor: 0n,
    ...overrides,
  });

  const txInput = {
    id: "00000000-0000-4000-8000-000000004001",
    vendorId: VENDOR_ID,
    kind: "purchase" as const,
    amountMinor: 4200n,
    date: "2026-05-03",
    purchaserId: MEMBER_A,
    distinctPurchaseIds: new Set<string>(),
  };

  it("matches exact 1:1 unsettled itemized order Purchase without creating duplicate Expenses", () => {
    const p1 = makePurchaseCandidate(
      "00000000-0000-4000-8000-000000005001",
      "PUR-AAA01",
    );
    expect(matchBankTransactionToPurchases(txInput, [p1])).toEqual({
      kind: "unique",
      purchase: p1,
    });
  });

  it("allows shared household card (null purchaser) to match member order, but rejects cross-member card", () => {
    const p1 = makePurchaseCandidate(
      "00000000-0000-4000-8000-000000005001",
      "PUR-AAA01",
      { purchaserId: MEMBER_A },
    );
    expect(arePurchasersCompatible(null, MEMBER_A)).toBe(true);
    expect(arePurchasersCompatible(MEMBER_B, MEMBER_A)).toBe(false);

    expect(
      matchBankTransactionToPurchases({ ...txInput, purchaserId: null }, [p1]),
    ).toEqual({ kind: "unique", purchase: p1 });

    expect(
      matchBankTransactionToPurchases({ ...txInput, purchaserId: MEMBER_B }, [
        p1,
      ]),
    ).toEqual({ kind: "none" });
  });

  it("skips already-settled Purchases and surfaces ambiguity when two unsettled orders match", () => {
    const p1 = makePurchaseCandidate(
      "00000000-0000-4000-8000-000000005001",
      "PUR-AAA01",
    );
    const p2 = makePurchaseCandidate(
      "00000000-0000-4000-8000-000000005002",
      "PUR-BBB02",
      { date: "2026-05-02" },
    );
    expect(matchBankTransactionToPurchases(txInput, [p1, p2])).toEqual({
      kind: "ambiguous",
      purchases: [p1, p2],
    });

    const settledP1 = makePurchaseCandidate(
      "00000000-0000-4000-8000-000000005001",
      "PUR-AAA01",
      {
        previouslySettledSameDirectionMinor: 4200n,
        capacity: {
          ...p1.capacity,
          settlements: [
            {
              transactionId: "00000000-0000-4000-8000-000000004099",
              transactionCode: "TXN-OLD99",
              amountMinor: 4200n,
              transactionAmountMinor: 4200n,
              allocatedMinor: 4200n,
              deleted: false,
              accountDeleted: false,
              status: "posted",
              ledgerTransferId: null,
              kind: "purchase",
            },
          ],
        },
      },
    );
    expect(matchBankTransactionToPurchases(txInput, [settledP1, p2])).toEqual({
      kind: "unique",
      purchase: p2,
    });
  });

  it("refuses opposite settlement direction (buying charge onto a sale Purchase)", () => {
    const salePurchase = makePurchaseCandidate(
      "00000000-0000-4000-8000-000000005003",
      "PUR-SAL03",
      {
        direction: "sale",
        capacity: {
          lines: [
            {
              costMinor: -4200n,
              lineKind: "principal",
              future: false,
              economicRole: "vendor",
              bookingTransactionCode: null,
            },
          ],
          settlements: [],
        },
      },
    );
    expect(matchBankTransactionToPurchases(txInput, [salePurchase])).toEqual({
      kind: "none",
    });
  });
});

describe("matchOrderToExistingPurchases (order-first, order-after-bank, and Souvla dedup)", () => {
  const bankLumpCandidate = (
    id: string,
    shortcode: string,
    overrides: Partial<OrderPurchaseMatchCandidate> = {},
  ): OrderPurchaseMatchCandidate => ({
    id,
    shortcode,
    vendorId: VENDOR_ID,
    vendorAccountId: null,
    orderId: null,
    date: "2026-06-10",
    statedTotal: null,
    purchaserId: MEMBER_A,
    hasItemizedLines: false,
    isReplaceableLump: true,
    lumpCostMinor: 6699n,
    itemizedTotalMinor: null,
    settledMinor: 6699n,
    allocationTransactionIds: ["00000000-0000-4000-8000-000000008001"],
    ...overrides,
  });

  const itemizedOrderCandidate = (
    id: string,
    shortcode: string,
    overrides: Partial<OrderPurchaseMatchCandidate> = {},
  ): OrderPurchaseMatchCandidate => ({
    id,
    shortcode,
    vendorId: VENDOR_ID,
    vendorAccountId: VENDOR_ACCOUNT_A,
    orderId: null,
    date: "2026-06-10",
    statedTotal: 6699n,
    purchaserId: MEMBER_A,
    hasItemizedLines: true,
    isReplaceableLump: false,
    lumpCostMinor: null,
    itemizedTotalMinor: 6699n,
    settledMinor: 0n,
    allocationTransactionIds: [],
    ...overrides,
  });

  const baseOrder = {
    vendorId: VENDOR_ID,
    canonicalOrderId: null,
    date: "2026-06-10",
    totalMinor: 6699n,
    purchaserId: MEMBER_A,
    linkedPurchaseId: null,
    distinctPurchaseIds: new Set<string>(),
  };

  it("creates a new Purchase when no existing candidate matches (order-first)", () => {
    expect(matchOrderToExistingPurchases(baseOrder, [])).toEqual({
      kind: "create_new",
    });
  });

  it("enriches an exact 1:1 un-itemized bank Purchase (order-after-bank)", () => {
    const bank = bankLumpCandidate(
      "00000000-0000-4000-8000-000000006001",
      "PUR-BNK01",
    );
    expect(
      matchOrderToExistingPurchases(
        { ...baseOrder, canonicalOrderId: "ORD-771" },
        [bank],
      ),
    ).toEqual({
      kind: "enrich_bank_purchase",
      purchase: bank,
    });
  });

  it("auto-merges Souvla-class duplicate bank lump Purchase into itemized order Purchase", () => {
    const bankDup = bankLumpCandidate(
      "00000000-0000-4000-8000-000000006001",
      "PUR-BNK01",
    );
    const itemized = itemizedOrderCandidate(
      "00000000-0000-4000-8000-000000006002",
      "PUR-ORD02",
    );

    expect(
      matchOrderToExistingPurchases(baseOrder, [bankDup, itemized]),
    ).toEqual({
      kind: "merge_bank_into_itemized",
      survivor: itemized,
      bankDuplicate: bankDup,
    });
  });

  it("matches existing order by normalized canonical orderId", () => {
    const existing = itemizedOrderCandidate(
      "00000000-0000-4000-8000-000000006003",
      "PUR-ORD03",
      { orderId: "Order #SYN-555" },
    );

    expect(
      matchOrderToExistingPurchases(
        { ...baseOrder, canonicalOrderId: "syn-555" },
        [existing],
      ),
    ).toEqual({
      kind: "existing_order",
      purchase: existing,
    });
  });

  it("returns ambiguous (for 2-record Purchase NeedsYouQuestion) when multiple bank Purchases match", () => {
    const bank1 = bankLumpCandidate(
      "00000000-0000-4000-8000-000000006001",
      "PUR-BNK01",
    );
    const bank2 = bankLumpCandidate(
      "00000000-0000-4000-8000-000000006004",
      "PUR-BNK04",
      {
        date: "2026-06-11",
        allocationTransactionIds: ["00000000-0000-4000-8000-000000008002"],
      },
    );

    expect(matchOrderToExistingPurchases(baseOrder, [bank1, bank2])).toEqual({
      kind: "ambiguous",
      candidates: [bank1, bank2],
      reason: "multiple_bank_purchases",
    });
  });
});

describe("planAdjustmentRefinement (idempotent order line reconciliation)", () => {
  const taxExpense = {
    id: "00000000-0000-4000-8000-000000004001",
    name: "Taxes",
    cost: 35n,
    lineKind: "tax",
  };
  const taxLine = { title: "Taxes", amountMinor: 35n, lineKind: "tax" };

  it("keeps an identical recorded tax line instead of deleting and recreating it", () => {
    expect(planAdjustmentRefinement([taxExpense], [taxLine])).toEqual({
      kept: [{ expenseId: taxExpense.id, line: taxLine }],
      removedIds: [],
      inserted: [],
    });
  });

  it("replaces only adjustments whose amount or kind changed", () => {
    const shipping = {
      id: "00000000-0000-4000-8000-000000004002",
      name: "Shipping",
      cost: 599n,
      lineKind: "shipping",
    };
    const newTax = { title: "Taxes", amountMinor: 40n, lineKind: "tax" };
    const keptShipping = {
      title: "Shipping",
      amountMinor: 599n,
      lineKind: "shipping",
    };
    expect(
      planAdjustmentRefinement([taxExpense, shipping], [keptShipping, newTax]),
    ).toEqual({
      kept: [{ expenseId: shipping.id, line: keptShipping }],
      removedIds: [taxExpense.id],
      inserted: [newTax],
    });
  });
});
