import { parseEntityId } from "@cubby/schemas/identifiers";
import { describe, expect, it } from "vite-plus/test";

import {
  planPurchaseEnrichment,
  canInsertAllocationExpense,
  planAdjustmentRefinement,
  isReplaceableBankLumpPurchase,
  checkLumpReplacementConservation,
} from "~/domains/purchase-money/server/policy/order-enrichment";
import {
  arePurchasersCompatible,
  type BankPurchaseMatchCandidate,
  matchBankTransactionToPurchases,
  type OrderPurchaseMatchCandidate,
  type OrderMatchInput,
  matchOrderToExistingPurchases,
  matchOrderObservation,
  receiptTarget,
  allocationsAgreeWithTenders,
  foreignFxToleranceMinor,
  isWithinForeignFxTolerance,
  splitStoredValueCardResidual,
} from "~/domains/purchase-money/server/policy/order-match";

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

  it("skips already-settled Purchases and reports a tie when two unsettled orders match", () => {
    const p1 = makePurchaseCandidate(
      "00000000-0000-4000-8000-000000005001",
      "PUR-AAA01",
    );
    const p2 = makePurchaseCandidate(
      "00000000-0000-4000-8000-000000005002",
      "PUR-BBB02",
      { date: "2026-05-02" },
    );
    expect(
      matchBankTransactionToPurchases({ ...txInput, provedPaymentId: p2.id }, [
        p1,
        p2,
      ]),
    ).toEqual({ kind: "unique", purchase: p2 });
    expect(
      matchBankTransactionToPurchases(
        { ...txInput, provedPaymentId: "outside" },
        [p1, p2],
      ).kind,
    ).toBe("ambiguous");
    const tie = matchBankTransactionToPurchases(txInput, [p1, p2]);
    expect(tie).toEqual({ kind: "ambiguous", purchases: [p1, p2] });
    expect(matchBankTransactionToPurchases(txInput, [p2, p1])).toMatchObject({
      kind: "ambiguous",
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

  it("matches a late refund (>14 days after original Purchase) via its negative refund line date and still holds ambiguous pairs", () => {
    const makeLateRefundPurchase = (id: string, shortcode: string) =>
      makePurchaseCandidate(id, shortcode, {
        date: "2026-01-15",
        statedTotal: 10_000n,
        capacity: {
          purchaseDate: "2026-01-15",
          statedTotalMinor: 10_000n,
          lines: [
            {
              costMinor: 10_000n,
              lineKind: "principal",
              future: false,
              economicRole: "vendor",
              date: "2026-01-15",
              bookingTransactionCode: null,
            },
            {
              costMinor: -2000n,
              lineKind: "principal",
              future: false,
              economicRole: "vendor",
              date: "2026-02-28",
              bookingTransactionCode: null,
            },
          ],
          settlements: [
            {
              transactionId: "00000000-0000-4000-8000-000000004098",
              transactionCode: "TXN-CHG98",
              amountMinor: 10_000n,
              transactionAmountMinor: 10_000n,
              allocatedMinor: 10_000n,
              deleted: false,
              accountDeleted: false,
              status: "posted",
              ledgerTransferId: null,
              kind: "purchase",
            },
          ],
        },
        previouslySettledSameDirectionMinor: 0n,
      });

    const p1 = makeLateRefundPurchase(
      "00000000-0000-4000-8000-000000005011",
      "PUR-RFD11",
    );
    const p2 = makeLateRefundPurchase(
      "00000000-0000-4000-8000-000000005012",
      "PUR-RFD12",
    );
    const refundTxInput = {
      ...txInput,
      id: "00000000-0000-4000-8000-000000004011",
      kind: "refund" as const,
      amountMinor: -2000n,
      date: "2026-03-02",
    };

    expect(matchBankTransactionToPurchases(refundTxInput, [p1])).toEqual({
      kind: "unique",
      purchase: p1,
    });
    expect(matchBankTransactionToPurchases(refundTxInput, [p1, p2])).toEqual({
      kind: "ambiguous",
      purchases: [p1, p2],
    });
  });

  it("holds a credit ambiguous when an exact-amount candidate competes with a larger plausible partial-return candidate", () => {
    const makeCandidate = (
      id: string,
      shortcode: string,
      refundLineMinor: bigint,
    ) =>
      makePurchaseCandidate(id, shortcode, {
        date: "2026-05-01",
        statedTotal: 10_000n,
        capacity: {
          purchaseDate: "2026-05-01",
          statedTotalMinor: 10_000n,
          lines: [
            {
              costMinor: 10_000n,
              lineKind: "principal",
              future: false,
              economicRole: "vendor",
              date: "2026-05-01",
              bookingTransactionCode: null,
            },
            {
              costMinor: refundLineMinor,
              lineKind: "principal",
              future: false,
              economicRole: "vendor",
              date: "2026-05-04",
              bookingTransactionCode: null,
            },
          ],
          settlements: [
            {
              transactionId: `00000000-0000-4000-8000-00000000${shortcode.slice(-4)}`,
              transactionCode: `TXN-${shortcode.slice(-5)}`,
              amountMinor: 10_000n,
              transactionAmountMinor: 10_000n,
              allocatedMinor: 10_000n,
              deleted: false,
              accountDeleted: false,
              status: "posted",
              ledgerTransferId: null,
              kind: "purchase",
              date: "2026-05-01",
            },
          ],
        },
        previouslySettledSameDirectionMinor: 0n,
      });

    const exact = makeCandidate(
      "00000000-0000-4000-8000-000000005021",
      "PUR-EX021",
      -2000n,
    );
    const larger = makeCandidate(
      "00000000-0000-4000-8000-000000005022",
      "PUR-LG022",
      -4000n,
    );
    const refundTxInput = {
      ...txInput,
      id: "00000000-0000-4000-8000-000000004021",
      kind: "refund" as const,
      amountMinor: -2000n,
      date: "2026-05-06",
    };

    expect(
      matchBankTransactionToPurchases(refundTxInput, [exact, larger]),
    ).toEqual({
      kind: "ambiguous",
      purchases: [exact, larger],
    });
    expect(matchBankTransactionToPurchases(refundTxInput, [larger])).toEqual({
      kind: "none",
    });
  });

  it("refuses to let an already-settled negative refund line anchor an unrelated later credit", () => {
    const baseLines = (febBookingCode: string | null) => [
      {
        costMinor: 10_000n,
        lineKind: "principal",
        future: false,
        economicRole: "vendor",
        date: "2026-01-15",
        bookingTransactionCode: null,
      },
      {
        costMinor: -2000n,
        lineKind: "principal",
        future: false,
        economicRole: "vendor",
        date: "2026-01-20",
        bookingTransactionCode: null,
      },
      {
        costMinor: -2000n,
        lineKind: "principal",
        future: false,
        economicRole: "vendor",
        date: "2026-02-28",
        bookingTransactionCode: febBookingCode,
      },
    ];
    const makeSettledFebCandidate = (options: {
      febBookingCode: string | null;
      settlementDate?: string | null;
    }) =>
      makePurchaseCandidate(
        "00000000-0000-4000-8000-000000005031",
        "PUR-SET31",
        {
          date: "2026-01-15",
          statedTotal: 10_000n,
          capacity: {
            purchaseDate: "2026-01-15",
            statedTotalMinor: 10_000n,
            lines: baseLines(options.febBookingCode),
            settlements: [
              {
                transactionId: "00000000-0000-4000-8000-000000004030",
                transactionCode: "TXN-CHG30",
                amountMinor: 10_000n,
                transactionAmountMinor: 10_000n,
                allocatedMinor: 10_000n,
                deleted: false,
                accountDeleted: false,
                status: "posted",
                ledgerTransferId: null,
                kind: "purchase",
                date: "2026-01-15",
              },
              {
                transactionId: "00000000-0000-4000-8000-000000004031",
                transactionCode: "TXN-RFD31",
                amountMinor: -2000n,
                transactionAmountMinor: -2000n,
                allocatedMinor: -2000n,
                deleted: false,
                accountDeleted: false,
                status: "posted",
                ledgerTransferId: null,
                kind: "refund",
                date: options.settlementDate,
              },
            ],
          },
          previouslySettledSameDirectionMinor: -2000n,
        },
      );

    const marchCredit = {
      ...txInput,
      id: "00000000-0000-4000-8000-000000004032",
      kind: "refund" as const,
      amountMinor: -2000n,
      date: "2026-03-02",
    };

    // Case 1: Feb line explicitly paired via bookingTransactionCode -> cannot anchor Mar credit.
    expect(
      matchBankTransactionToPurchases(marchCredit, [
        makeSettledFebCandidate({
          febBookingCode: "TXN-RFD31",
          settlementDate: "2026-03-01",
        }),
      ]),
    ).toEqual({ kind: "none" });
    // Case 2: Feb line unbooked, live settlement dated Mar 1 -> consumes Feb line -> none.
    expect(
      matchBankTransactionToPurchases(marchCredit, [
        makeSettledFebCandidate({
          febBookingCode: null,
          settlementDate: "2026-03-01",
        }),
      ]),
    ).toEqual({ kind: "none" });
    // Case 3: Feb line unbooked, live settlement undated -> cannot prove Feb is unsettled -> none.
    expect(
      matchBankTransactionToPurchases(marchCredit, [
        makeSettledFebCandidate({
          febBookingCode: null,
          settlementDate: null,
        }),
      ]),
    ).toEqual({ kind: "none" });
    // Positive control: Jan line was settled by a Jan 22 refund, leaving Feb line unsettled -> unique.
    const settledJanCandidate = makeSettledFebCandidate({
      febBookingCode: null,
      settlementDate: "2026-01-22",
    });
    expect(
      matchBankTransactionToPurchases(marchCredit, [settledJanCandidate]),
    ).toEqual({
      kind: "unique",
      purchase: settledJanCandidate,
    });
  });

  it("handles equidistant prior refund settlement ties order-independently and requires full in-window unsettled capacity", () => {
    // Case A: Equal refund lines on Feb 10 & Feb 22, prior settlement on Feb 16
    // (6 days from both -> exact tie), incoming credit on Mar 2.
    // Must return `none` regardless of line array order.
    const feb10Line = {
      costMinor: -2000n,
      lineKind: "principal",
      future: false,
      economicRole: "vendor",
      date: "2026-02-10",
      bookingTransactionCode: null,
    };
    const feb22Line = {
      costMinor: -2000n,
      lineKind: "principal",
      future: false,
      economicRole: "vendor",
      date: "2026-02-22",
      bookingTransactionCode: null,
    };
    const origLine = {
      costMinor: 10_000n,
      lineKind: "principal",
      future: false,
      economicRole: "vendor",
      date: "2026-01-15",
      bookingTransactionCode: null,
    };
    const makeTieCandidate = (orderedRefundLines: (typeof feb10Line)[]) =>
      makePurchaseCandidate(
        "00000000-0000-4000-8000-000000005041",
        "PUR-TIE41",
        {
          date: "2026-01-15",
          statedTotal: 10_000n,
          capacity: {
            purchaseDate: "2026-01-15",
            statedTotalMinor: 10_000n,
            lines: [origLine, ...orderedRefundLines],
            settlements: [
              {
                transactionId: "00000000-0000-4000-8000-000000004040",
                transactionCode: "TXN-CHG40",
                amountMinor: 10_000n,
                transactionAmountMinor: 10_000n,
                allocatedMinor: 10_000n,
                deleted: false,
                accountDeleted: false,
                status: "posted",
                ledgerTransferId: null,
                kind: "purchase",
                date: "2026-01-15",
              },
              {
                transactionId: "00000000-0000-4000-8000-000000004041",
                transactionCode: "TXN-RFD41",
                amountMinor: -2000n,
                transactionAmountMinor: -2000n,
                allocatedMinor: -2000n,
                deleted: false,
                accountDeleted: false,
                status: "posted",
                ledgerTransferId: null,
                kind: "refund",
                date: "2026-02-16",
              },
            ],
          },
          previouslySettledSameDirectionMinor: -2000n,
        },
      );

    const mar2Credit = {
      ...txInput,
      id: "00000000-0000-4000-8000-000000004042",
      kind: "refund" as const,
      amountMinor: -2000n,
      date: "2026-03-02",
    };

    expect(
      matchBankTransactionToPurchases(mar2Credit, [
        makeTieCandidate([feb10Line, feb22Line]),
      ]),
    ).toEqual({ kind: "none" });
    expect(
      matchBankTransactionToPurchases(mar2Credit, [
        makeTieCandidate([feb22Line, feb10Line]),
      ]),
    ).toEqual({ kind: "none" });

    // Case B: $20 credit with only $1 unsettled inside window + $19 unsettled outside window -> none.
    const partialWindowCandidate = makePurchaseCandidate(
      "00000000-0000-4000-8000-000000005042",
      "PUR-WIN42",
      {
        date: "2026-01-15",
        statedTotal: 10_000n,
        capacity: {
          purchaseDate: "2026-01-15",
          statedTotalMinor: 10_000n,
          lines: [
            origLine,
            {
              costMinor: -1900n,
              lineKind: "principal",
              future: false,
              economicRole: "vendor",
              date: "2026-01-20",
              bookingTransactionCode: null,
            },
            {
              costMinor: -100n,
              lineKind: "principal",
              future: false,
              economicRole: "vendor",
              date: "2026-02-28",
              bookingTransactionCode: null,
            },
          ],
          settlements: [
            {
              transactionId: "00000000-0000-4000-8000-000000004043",
              transactionCode: "TXN-CHG43",
              amountMinor: 10_000n,
              transactionAmountMinor: 10_000n,
              allocatedMinor: 10_000n,
              deleted: false,
              accountDeleted: false,
              status: "posted",
              ledgerTransferId: null,
              kind: "purchase",
              date: "2026-01-15",
            },
          ],
        },
        previouslySettledSameDirectionMinor: 0n,
      },
    );
    expect(
      matchBankTransactionToPurchases(mar2Credit, [partialWindowCandidate]),
    ).toEqual({ kind: "none" });
  });
});

describe("matchOrderToExistingPurchases (order-first, order-after-bank, and itemized dedup)", () => {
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
    allocationAccounts: [],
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
    allocationAccounts: [],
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

  const decide = (
    input: OrderMatchInput,
    candidates: OrderPurchaseMatchCandidate[],
  ) =>
    matchOrderObservation(
      input,
      candidates,
      14,
      {
        purchaserId: MEMBER_A,
        purchaserOverrideId: null,
        vendorAccountId: null,
      },
      false,
    )?.match;

  it("holds equal bank candidates regardless of record id or arrival order", () => {
    const a = bankLumpCandidate(
      "00000000-0000-4000-8000-000000006001",
      "PUR-AAA01",
    );
    const b = {
      ...a,
      id: "00000000-0000-4000-8000-000000006002",
      shortcode: "PUR-AAA02",
    };
    for (const candidates of [
      [a, b],
      [b, a],
    ])
      expect(decide(baseOrder, candidates)).toMatchObject({
        kind: "ambiguous",
        reason: "multiple_bank_purchases",
      });
  });

  it("holds an unnumbered document when a numbered Purchase rivals the orderless match", () => {
    const orderless = itemizedOrderCandidate(
      "00000000-0000-4000-8000-000000006011",
      "PUR-ORD01",
    );
    const numbered = itemizedOrderCandidate(
      "00000000-0000-4000-8000-000000006012",
      "PUR-ORD02",
      { orderId: "SYNTH-ALT-123" },
    );
    expect(decide(baseOrder, [orderless])).toMatchObject({
      kind: "existing_order",
      purchase: orderless,
    });
    expect(decide(baseOrder, [orderless, numbered])).toMatchObject({
      kind: "ambiguous",
      reason: "multiple_itemized_matches",
      candidates: [orderless, numbered],
    });
  });

  it("uses an explicitly targeted receipt's Purchase owner for payment without writing ownership", () => {
    const target = itemizedOrderCandidate(
      "00000000-0000-4000-8000-000000006003",
      "PUR-BNK03",
      { purchaserId: MEMBER_B, vendorAccountId: VENDOR_ACCOUNT_B },
    );
    const result = matchOrderObservation(
      { ...baseOrder, linkedPurchaseId: target.id },
      [target],
      3,
      {
        purchaserId: MEMBER_A,
        purchaserOverrideId: MEMBER_A,
        vendorAccountId: VENDOR_ACCOUNT_A,
      },
      true,
    );
    expect(result).toMatchObject({
      match: { kind: "existing_order", purchase: target },
      purchaserId: MEMBER_B,
      purchaserOverrideId: null,
      vendorAccountId: null,
    });
  });

  describe("known sibling retailers", () => {
    const SIBLING_VENDOR_ID = "00000000-0000-4000-8000-0000000000f2";
    const siblingOrder = {
      ...baseOrder,
      canonicalOrderId: "111-0000000-0000009",
      siblingVendorIds: [SIBLING_VENDOR_ID],
    };
    const siblingPurchase = (overrides: Partial<OrderPurchaseMatchCandidate>) =>
      itemizedOrderCandidate(
        "00000000-0000-4000-8000-000000006101",
        "PUR-SIB01",
        {
          vendorId: SIBLING_VENDOR_ID,
          orderId: "111-0000000-0000009",
          ...overrides,
        },
      );

    it("matches the sibling's Purchase by the exact order id", () => {
      const sibling = siblingPurchase({});
      expect(matchOrderToExistingPurchases(siblingOrder, [sibling])).toEqual({
        kind: "existing_order",
        purchase: sibling,
      });
    });

    it("prefers this Vendor's own Purchase of the order", () => {
      const sibling = siblingPurchase({});
      const own = itemizedOrderCandidate(
        "00000000-0000-4000-8000-000000006102",
        "PUR-SIB02",
        { orderId: "111-0000000-0000009" },
      );
      expect(
        matchOrderToExistingPurchases(siblingOrder, [sibling, own]),
      ).toEqual({ kind: "existing_order", purchase: own });
    });

    it("never matches another member's sibling Purchase", () => {
      expect(
        matchOrderToExistingPurchases(siblingOrder, [
          siblingPurchase({ purchaserId: MEMBER_B }),
        ]),
      ).toEqual({ kind: "create_new" });
    });

    it("asks about a sibling's Purchase of this order without an owner", () => {
      const unowned = siblingPurchase({ purchaserId: null });
      expect(
        matchOrderToExistingPurchases(siblingOrder, [unowned]),
      ).toMatchObject({ kind: "ambiguous", candidates: [unowned] });
      expect(
        matchOrderToExistingPurchases(
          { ...siblingOrder, distinctPurchaseIds: new Set([unowned.id]) },
          [unowned],
        ),
      ).toEqual({ kind: "create_new" });
    });

    it("never folds a sibling's bank lump by date and amount", () => {
      const lump = bankLumpCandidate(
        "00000000-0000-4000-8000-000000006103",
        "PUR-SIB03",
        { vendorId: SIBLING_VENDOR_ID },
      );
      expect(
        matchOrderToExistingPurchases(
          { ...siblingOrder, canonicalOrderId: null },
          [lump],
        ),
      ).toEqual({ kind: "create_new" });
    });

    it("ignores an unrelated Vendor's Purchase of the same order id", () => {
      expect(
        matchOrderToExistingPurchases(
          { ...siblingOrder, siblingVendorIds: [] },
          [siblingPurchase({})],
        ),
      ).toEqual({ kind: "create_new" });
    });
  });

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

  it("auto-merges a duplicate bank lump Purchase into itemized order Purchase", () => {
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

  it("keeps competing bank Purchases unresolved even on different dates", () => {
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

    const raw = matchOrderToExistingPurchases(baseOrder, [bank1, bank2]);
    expect(raw).toEqual({
      kind: "ambiguous",
      candidates: [bank1, bank2],
      reason: "multiple_bank_purchases",
    });
    expect(decide(baseOrder, [bank1, bank2])).toEqual(raw);
  });

  it("holds competing same-order-id Purchases", () => {
    const early = itemizedOrderCandidate(
      "00000000-0000-4000-8000-000000006011",
      "PUR-ORD11",
      { orderId: "SYN-900", date: "2026-06-01" },
    );
    const near = itemizedOrderCandidate(
      "00000000-0000-4000-8000-000000006012",
      "PUR-ORD12",
      { orderId: "SYN-900", date: "2026-06-09" },
    );
    const order = { ...baseOrder, canonicalOrderId: "SYN-900" };
    const raw = matchOrderToExistingPurchases(order, [early, near]);
    expect(raw).toMatchObject({
      kind: "ambiguous",
      reason: "multiple_order_id_matches",
    });
    expect(decide(order, [early, near])).toEqual(raw);
  });

  it("keeps the order on its own Purchase when a bank duplicate cannot merge", () => {
    const itemized = itemizedOrderCandidate(
      "00000000-0000-4000-8000-000000006021",
      "PUR-ORD21",
      { orderId: "SYN-901", settledMinor: 6699n },
    );
    const bankDup = bankLumpCandidate(
      "00000000-0000-4000-8000-000000006022",
      "PUR-BNK22",
    );
    const order = { ...baseOrder, canonicalOrderId: "SYN-901" };
    const raw = matchOrderToExistingPurchases(order, [itemized, bankDup]);
    expect(raw).toMatchObject({
      kind: "ambiguous",
      reason: "bank_duplicate_requires_review",
    });
    expect(decide(order, [itemized, bankDup])).toEqual({
      kind: "existing_order",
      purchase: itemized,
    });
  });

  it("keeps the proved order separate from competing bank duplicates", () => {
    const itemized = itemizedOrderCandidate(
      "00000000-0000-4000-8000-000000006031",
      "PUR-ORD31",
      { orderId: "SYN-902" },
    );
    const farDup = bankLumpCandidate(
      "00000000-0000-4000-8000-000000006032",
      "PUR-BNK32",
      { date: "2026-06-13" },
    );
    const nearDup = bankLumpCandidate(
      "00000000-0000-4000-8000-000000006033",
      "PUR-BNK33",
      {
        date: "2026-06-11",
        allocationTransactionIds: ["00000000-0000-4000-8000-000000008003"],
      },
    );
    const order = { ...baseOrder, canonicalOrderId: "SYN-902" };
    const candidates = [itemized, farDup, nearDup];
    const raw = matchOrderToExistingPurchases(order, candidates);
    expect(raw).toMatchObject({
      kind: "ambiguous",
      reason: "multiple_bank_duplicates",
    });
    expect(decide(order, candidates)).toEqual({
      kind: "existing_order",
      purchase: itemized,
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

describe("allocationsAgreeWithTenders (split receipt tender guard)", () => {
  const card = (amountMinor: bigint) => ({
    accountId: "00000000-0000-4000-8000-00000000c001",
    storedValue: false,
    amountMinor,
  });
  const gift = (amountMinor: bigint) => ({
    accountId: "00000000-0000-4000-8000-00000000c002",
    storedValue: true,
    amountMinor,
  });
  const split = [
    { tender: "stored_value", amount: 40 },
    { tender: "card", amount: 35 },
    { tender: "card", amount: 25 },
  ];

  it("accepts a statement Purchase whose card legs are exactly the receipt's charges", () => {
    expect(allocationsAgreeWithTenders([card(3_500n)], split)).toBe(true);
    expect(
      allocationsAgreeWithTenders(
        [card(2_500n), card(3_500n), gift(4_000n)],
        split,
      ),
    ).toBe(true);
  });

  it("refuses a card lump for the whole gross of a gift card split", () => {
    expect(allocationsAgreeWithTenders([card(10_000n)], split)).toBe(false);
    expect(
      allocationsAgreeWithTenders([card(3_500n), card(3_500n)], split),
    ).toBe(false);
    expect(allocationsAgreeWithTenders([], split)).toBe(false);
  });

  it("never folds an all-gift-card receipt into a card-paid lump", () => {
    const allGift = [{ tender: "stored_value", amount: 60 }];
    expect(allocationsAgreeWithTenders([card(6_000n)], allGift)).toBe(false);
    expect(allocationsAgreeWithTenders([gift(6_000n)], allGift)).toBe(true);
  });

  it("ignores refund credits when comparing charges", () => {
    expect(
      allocationsAgreeWithTenders([card(3_500n), card(-1_000n)], split),
    ).toBe(true);
  });
});

describe("foreign-currency FX bank-lump tolerance matching", () => {
  const cardAlloc = (amountMinor: bigint) => ({
    accountId: "00000000-0000-4000-8000-00000000c011",
    storedValue: false,
    amountMinor,
  });

  const makeLump = (
    id: string,
    amountMinor: bigint,
  ): OrderPurchaseMatchCandidate => ({
    id,
    shortcode: "PUR-FXLMP1",
    vendorId: VENDOR_ID,
    vendorAccountId: null,
    orderId: null,
    date: "2026-08-15",
    statedTotal: amountMinor,
    purchaserId: MEMBER_A,
    hasItemizedLines: false,
    isReplaceableLump: true,
    lumpCostMinor: amountMinor,
    itemizedTotalMinor: null,
    settledMinor: amountMinor,
    allocationTransactionIds: [`tx-${id}`],
    allocationAccounts: [cardAlloc(amountMinor)],
  });

  it("applies the ±3% band floored at 50c and capped at $2.00", () => {
    expect(foreignFxToleranceMinor(1_000n)).toBe(50n);
    expect(foreignFxToleranceMinor(3_000n)).toBe(90n);
    expect(foreignFxToleranceMinor(10_000n)).toBe(200n);
    expect(isWithinForeignFxTolerance(1_050n, 1_000n)).toBe(true);
    expect(isWithinForeignFxTolerance(1_051n, 1_000n)).toBe(false);
    expect(isWithinForeignFxTolerance(10_200n, 10_000n)).toBe(true);
    expect(isWithinForeignFxTolerance(10_201n, 10_000n)).toBe(false);
  });

  it("matches a foreign-currency order to a replaceable USD bank lump within tolerance", () => {
    const itemized: OrderPurchaseMatchCandidate = {
      id: "pur-fx-itemized",
      shortcode: "PUR-FXITM1",
      vendorId: VENDOR_ID,
      vendorAccountId: VENDOR_ACCOUNT_A,
      orderId: "TRIP-FX-100",
      date: "2026-08-14",
      statedTotal: 2_000n,
      sourceCurrency: "EUR",
      purchaserId: MEMBER_A,
      hasItemizedLines: true,
      isReplaceableLump: false,
      lumpCostMinor: null,
      itemizedTotalMinor: 2_000n,
      settledMinor: 0n,
      allocationTransactionIds: [],
      allocationAccounts: [],
    };
    const withinSpread = makeLump("pur-fx-lump-ok", 2_055n);
    const foreignInput: OrderMatchInput = {
      vendorId: VENDOR_ID,
      canonicalOrderId: "TRIP-FX-100",
      date: "2026-08-14",
      totalMinor: null,
      sourceCurrency: "EUR",
      purchaserId: MEMBER_A,
      linkedPurchaseId: null,
      distinctPurchaseIds: new Set(),
    };
    expect(
      matchOrderToExistingPurchases(foreignInput, [itemized, withinSpread]),
    ).toEqual({
      kind: "merge_bank_into_itemized",
      survivor: itemized,
      bankDuplicate: withinSpread,
    });

    // Outside tolerance (+$0.65 on $20.00 where max spread is $0.60) does not fold.
    const outsideSpread = makeLump("pur-fx-lump-far", 2_065n);
    expect(
      matchOrderToExistingPurchases(foreignInput, [itemized, outsideSpread]),
    ).toEqual({
      kind: "existing_order",
      purchase: itemized,
    });

    // Domestic USD order never uses FX tolerance.
    const usdInput: OrderMatchInput = {
      ...foreignInput,
      sourceCurrency: null,
      totalMinor: 2_000n,
    };
    const usdItemized: OrderPurchaseMatchCandidate = {
      ...itemized,
      sourceCurrency: null,
    };
    expect(
      matchOrderToExistingPurchases(usdInput, [usdItemized, withinSpread]),
    ).toEqual({
      kind: "existing_order",
      purchase: usdItemized,
    });
  });
});

describe("stored_value + card-residual bank-lump matching", () => {
  const cardAlloc = (amountMinor: bigint) => ({
    accountId: "00000000-0000-4000-8000-00000000c021",
    storedValue: false,
    amountMinor,
  });
  const storedAlloc = (amountMinor: bigint) => ({
    accountId: "00000000-0000-4000-8000-00000000c022",
    storedValue: true,
    amountMinor,
  });

  const splitPayments = [
    { tender: "stored_value", amount: 15 },
    { tender: "card", amount: 8.45 },
  ];

  it("extracts exact stored_value and single card residual splits", () => {
    expect(splitStoredValueCardResidual(splitPayments, 2_345n)).toEqual({
      storedValueMinor: 1_500n,
      cardResidualMinor: 845n,
    });
    expect(
      splitStoredValueCardResidual(
        [{ tender: "stored_value", amount: 15 }],
        1_500n,
      ),
    ).toBeNull();
    // Unknown or omitted tenders never qualify as a card residual.
    expect(
      splitStoredValueCardResidual(
        [
          { tender: "stored_value", amount: 15 },
          { tender: "unknown", amount: 8.45 },
        ],
        2_345n,
      ),
    ).toBeNull();
    expect(
      splitStoredValueCardResidual(
        [{ tender: "stored_value", amount: 15 }, { amount: 8.45 }],
        2_345n,
      ),
    ).toBeNull();
    expect(
      splitStoredValueCardResidual(
        [
          { tender: "stored_value", amount: 10 },
          { tender: "card", amount: 5 },
          { tender: "card", amount: 5 },
        ],
        2_000n,
      ),
    ).toBeNull();
  });

  it("matches a replaceable card lump equal to cardResidualMinor and passes receiptTarget", () => {
    const cardLump: OrderPurchaseMatchCandidate = {
      id: "pur-split-lump",
      shortcode: "PUR-SPLMP1",
      vendorId: VENDOR_ID,
      vendorAccountId: null,
      orderId: null,
      date: "2026-08-20",
      statedTotal: 845n,
      purchaserId: MEMBER_A,
      hasItemizedLines: false,
      isReplaceableLump: true,
      lumpCostMinor: 845n,
      itemizedTotalMinor: null,
      settledMinor: 845n,
      allocationTransactionIds: ["tx-card-845"],
      allocationAccounts: [cardAlloc(845n)],
    };
    const itemized: OrderPurchaseMatchCandidate = {
      id: "pur-split-order",
      shortcode: "PUR-SPORD1",
      vendorId: VENDOR_ID,
      vendorAccountId: VENDOR_ACCOUNT_A,
      orderId: "RIDE-SPLIT-1",
      date: "2026-08-20",
      statedTotal: 2_345n,
      purchaserId: MEMBER_A,
      hasItemizedLines: true,
      isReplaceableLump: false,
      lumpCostMinor: null,
      itemizedTotalMinor: 2_345n,
      settledMinor: 0n,
      allocationTransactionIds: [],
      allocationAccounts: [],
    };
    const input: OrderMatchInput = {
      vendorId: VENDOR_ID,
      canonicalOrderId: "RIDE-SPLIT-1",
      date: "2026-08-20",
      totalMinor: 2_345n,
      payments: splitPayments,
      purchaserId: MEMBER_A,
      linkedPurchaseId: null,
      distinctPurchaseIds: new Set(),
    };
    const ownership = {
      purchaserId: MEMBER_A,
      purchaserOverrideId: null,
      vendorAccountId: VENDOR_ACCOUNT_A,
    };

    // Order-first + card lump -> merge_bank_into_itemized.
    const merged = receiptTarget(
      input,
      [itemized, cardLump],
      14,
      ownership,
      false,
      splitPayments,
    );
    expect("match" in merged && merged.match).toEqual({
      kind: "merge_bank_into_itemized",
      survivor: itemized,
      bankDuplicate: cardLump,
    });

    // Also compatible when survivor already holds the stored_value allocation.
    const withStoredAlloc: OrderPurchaseMatchCandidate = {
      ...itemized,
      settledMinor: 1_500n,
      allocationTransactionIds: ["tx-stored-1500"],
      allocationAccounts: [storedAlloc(1_500n)],
    };
    const mergedWithStored = receiptTarget(
      input,
      [withStoredAlloc, cardLump],
      14,
      ownership,
      false,
      splitPayments,
    );
    expect("match" in mergedWithStored && mergedWithStored.match).toEqual({
      kind: "merge_bank_into_itemized",
      survivor: withStoredAlloc,
      bankDuplicate: cardLump,
    });

    // Bank-first card lump -> enrich_bank_purchase.
    const enriched = receiptTarget(
      input,
      [cardLump],
      14,
      ownership,
      false,
      splitPayments,
    );
    expect("match" in enriched && enriched.match).toEqual({
      kind: "enrich_bank_purchase",
      purchase: cardLump,
    });

    // Refuses a gross card lump ($23.45 on card) for a split-tender receipt.
    const grossCardLump: OrderPurchaseMatchCandidate = {
      ...cardLump,
      id: "pur-gross-card",
      statedTotal: 2_345n,
      lumpCostMinor: 2_345n,
      settledMinor: 2_345n,
      allocationAccounts: [cardAlloc(2_345n)],
    };
    const refused = receiptTarget(
      input,
      [grossCardLump],
      14,
      ownership,
      false,
      splitPayments,
    );
    expect("reason" in refused).toBe(true);

    // Never matches a stored_value account lump as a card residual.
    const storedLump: OrderPurchaseMatchCandidate = {
      ...cardLump,
      id: "pur-stored-lump",
      allocationAccounts: [storedAlloc(845n)],
    };
    expect(matchOrderToExistingPurchases(input, [storedLump])).toEqual({
      kind: "create_new",
    });

    // Refuses folding when survivor already has a card allocation that would
    // duplicate or exceed tenders when combined with the card lump.
    const alreadyCardSettled: OrderPurchaseMatchCandidate = {
      ...itemized,
      settledMinor: 845n,
      allocationTransactionIds: ["tx-existing-card-845"],
      allocationAccounts: [cardAlloc(845n)],
    };
    expect(
      matchOrderToExistingPurchases(input, [alreadyCardSettled, cardLump]),
    ).toEqual({
      kind: "ambiguous",
      candidates: [alreadyCardSettled, cardLump],
      reason: "bank_duplicate_requires_review",
    });

    // Refuses folding when survivor's expenses (800c) are smaller than the
    // split receipt total (1000c = 200c stored_value + 800c card), even though
    // survivorTotal === cardLump (800c === 800c) and combined allocations match
    // the receipt tenders (200c SV + 800c card = 1000c > 800c survivor).
    const smallSplitPayments = [
      { amount: 2, tender: "stored_value" },
      { amount: 8, tender: "card" },
    ] as const;
    const smallSurvivor: OrderPurchaseMatchCandidate = {
      ...itemized,
      id: "pur-split-small-survivor",
      shortcode: "PUR-SPSML1",
      orderId: "RIDE-SPLIT-SMALL",
      statedTotal: 800n,
      itemizedTotalMinor: 800n,
      settledMinor: 200n,
      allocationTransactionIds: ["tx-sv-200"],
      allocationAccounts: [storedAlloc(200n)],
    };
    const smallCardLump: OrderPurchaseMatchCandidate = {
      ...cardLump,
      id: "pur-split-small-lump",
      shortcode: "PUR-SPSML2",
      statedTotal: 800n,
      lumpCostMinor: 800n,
      settledMinor: 800n,
      allocationTransactionIds: ["tx-card-800"],
      allocationAccounts: [cardAlloc(800n)],
    };
    expect(
      matchOrderToExistingPurchases(
        {
          ...input,
          canonicalOrderId: "RIDE-SPLIT-SMALL",
          totalMinor: 1_000n,
          payments: smallSplitPayments,
        },
        [smallSurvivor, smallCardLump],
      ),
    ).toEqual({
      kind: "ambiguous",
      candidates: [smallSurvivor, smallCardLump],
      reason: "bank_duplicate_requires_review",
    });
  });

  it("verifies lump replacement conservation with stored_value split", () => {
    expect(
      checkLumpReplacementConservation({
        lumpCostMinor: 845n,
        settledAllocationsMinor: 845n,
        orderTotalMinor: 2_345n,
        newLineAmountsMinor: [2_000n, 345n],
        storedValueMinor: 1_500n,
      }),
    ).toEqual({ ok: true, totalMinor: 2_345n });

    expect(
      checkLumpReplacementConservation({
        lumpCostMinor: 845n,
        settledAllocationsMinor: 845n,
        orderTotalMinor: 2_345n,
        newLineAmountsMinor: [2_000n, 345n],
      }),
    ).toMatchObject({
      ok: false,
      reason: "lines_sum_differs_from_lump_expense",
    });
  });

  it("preserves ±14 day window by default and allows Day 15 only with a proved charge-date anchor", () => {
    const orderCandidate: BankPurchaseMatchCandidate = {
      id: "pur-delayed-1",
      shortcode: "PUR-DLY001",
      vendorId: VENDOR_ID,
      date: "2026-09-01",
      statedTotal: 6_000n,
      purchaserId: MEMBER_A,
      lifecycleDisposition: "active",
      direction: "buy",
      capacity: {
        lines: [
          {
            costMinor: 6_000n,
            future: false,
            economicRole: "vendor",
            lineKind: "principal",
            bookingTransactionCode: null,
          },
        ],
        settlements: [],
      },
      previouslySettledSameDirectionMinor: 0n,
    };
    const baseTx = {
      id: "tx-delayed",
      vendorId: VENDOR_ID,
      kind: "purchase" as const,
      amountMinor: 6_000n,
      purchaserId: MEMBER_A,
      distinctPurchaseIds: new Set<string>(),
    };

    // Day 14 (2026-09-15) matches within ±14 days without proved anchor.
    expect(
      matchBankTransactionToPurchases({ ...baseTx, date: "2026-09-15" }, [
        orderCandidate,
      ]).kind,
    ).toBe("unique");
    // Day 15 (2026-09-16) is outside ±14 days without proved anchor.
    expect(
      matchBankTransactionToPurchases({ ...baseTx, date: "2026-09-16" }, [
        orderCandidate,
      ]).kind,
    ).toBe("none");
    // Day 15 matches when independently anchored via proved chargedAt / shipment invoice date.
    expect(
      matchBankTransactionToPurchases(
        {
          ...baseTx,
          date: "2026-09-16",
          provedAnchorPurchaseIds: new Set([orderCandidate.id]),
        },
        [orderCandidate],
      ).kind,
    ).toBe("unique");

    // Order-side bank lump match: Day 15 lump requires provedChargeAnchors matching amount & tender within ±3 days.
    const day15Lump: OrderPurchaseMatchCandidate = {
      id: "pur-lump-d15",
      shortcode: "PUR-LD15",
      vendorId: VENDOR_ID,
      vendorAccountId: null,
      orderId: null,
      date: "2026-09-16",
      statedTotal: 6_000n,
      purchaserId: MEMBER_A,
      hasItemizedLines: false,
      isReplaceableLump: true,
      lumpCostMinor: 6_000n,
      itemizedTotalMinor: null,
      settledMinor: 6_000n,
      allocationTransactionIds: ["tx-d15"],
      allocationAccounts: [
        { accountId: "acct-1", storedValue: false, amountMinor: 6_000n },
      ],
    };
    const orderInput: OrderMatchInput = {
      vendorId: VENDOR_ID,
      canonicalOrderId: "SYN-DLY-15",
      date: "2026-09-01",
      totalMinor: 6_000n,
      purchaserId: MEMBER_A,
      linkedPurchaseId: null,
      distinctPurchaseIds: new Set(),
    };
    expect(matchOrderToExistingPurchases(orderInput, [day15Lump]).kind).toBe(
      "create_new",
    );
    expect(
      matchOrderToExistingPurchases(
        {
          ...orderInput,
          provedChargeAnchors: [
            { date: "2026-09-13", amountMinor: 6_000n, tender: "card" },
          ],
        },
        [day15Lump],
      ).kind,
    ).toBe("enrich_bank_purchase");
    // Day 16 (+4d past Day 12 anchor) does not match.
    expect(
      matchOrderToExistingPurchases(
        {
          ...orderInput,
          provedChargeAnchors: [
            { date: "2026-09-13", amountMinor: 6_000n, tender: "card" },
          ],
        },
        [{ ...day15Lump, date: "2026-09-17" }],
      ).kind,
    ).toBe("create_new");

    // Regression (P1 #7): 2 explicit Day-0 card legs ($40 + $60) + Day-15
    // full-total ($100) bank lump MUST NOT return enrich_bank_purchase!
    const day15FullLump: OrderPurchaseMatchCandidate = {
      ...day15Lump,
      id: "pur-lump-d15-full",
      date: "2026-09-16",
      statedTotal: 10_000n,
      lumpCostMinor: 10_000n,
      settledMinor: 10_000n,
      allocationAccounts: [
        { accountId: "acct-1", storedValue: false, amountMinor: 10_000n },
      ],
    };
    expect(
      matchOrderToExistingPurchases(
        {
          ...orderInput,
          totalMinor: 10_000n,
          payments: [
            { tender: "card", amount: 40 },
            { tender: "card", amount: 60 },
          ],
          provedChargeAnchors: [
            { date: "2026-09-01", amountMinor: 4_000n, tender: "card" },
            { date: "2026-09-01", amountMinor: 6_000n, tender: "card" },
          ],
        },
        [day15FullLump],
      ).kind,
    ).toBe("create_new");

    // Regression (P1 #2): $40 bank lump arrives before $100 receipt ($40 + $60 card legs)
    // -> receiptTarget MUST hold booking instead of create_new!
    const partialCardLump: OrderPurchaseMatchCandidate = {
      ...day15Lump,
      id: "pur-lump-40",
      date: "2026-09-02",
      statedTotal: 4_000n,
      lumpCostMinor: 4_000n,
      settledMinor: 4_000n,
      allocationAccounts: [
        { accountId: "acct-1", storedValue: false, amountMinor: 4_000n },
      ],
    };
    const heldPartial = receiptTarget(
      {
        ...orderInput,
        totalMinor: 10_000n,
        payments: [
          { tender: "card", amount: 40 },
          { tender: "card", amount: 60 },
        ],
      },
      [partialCardLump],
      14,
      {
        purchaserId: MEMBER_A,
        purchaserOverrideId: null,
        vendorAccountId: null,
      },
      false,
      [
        { tender: "card", amount: 40 },
        { tender: "card", amount: 60 },
      ],
    );
    expect("reason" in heldPartial).toBe(true);
  });

  it("fails closed order-independently when sum-only candidate lumps exceed subset search cap (P1 #3)", () => {
    const makeLump = (
      idx: number,
      amountMinor: bigint,
    ): OrderPurchaseMatchCandidate => ({
      id: `pur-sum-lump-${idx}`,
      shortcode: `PUR-SL${String(idx).padStart(3, "0")}`,
      vendorId: VENDOR_ID,
      vendorAccountId: null,
      orderId: null,
      date: "2026-09-02",
      statedTotal: amountMinor,
      purchaserId: MEMBER_A,
      hasItemizedLines: false,
      isReplaceableLump: true,
      lumpCostMinor: amountMinor,
      itemizedTotalMinor: null,
      settledMinor: amountMinor,
      allocationTransactionIds: [`tx-sum-${idx}`],
      allocationAccounts: [
        { accountId: "acct-1", storedValue: false, amountMinor },
      ],
    });
    // Every subset is divisible by three, so none can total 10,000 cents.
    const unrelated = Array.from({ length: 15 }, (_, idx) =>
      makeLump(idx + 1, idx < 7 ? 702n : 705n),
    );
    const orderInput: OrderMatchInput = {
      vendorId: VENDOR_ID,
      canonicalOrderId: "ORD-SUM-CAP-100",
      date: "2026-09-01",
      totalMinor: 10_000n,
      payments: [],
      purchaserId: MEMBER_A,
      linkedPurchaseId: null,
      distinctPurchaseIds: new Set(),
    };
    const ownership = {
      purchaserId: MEMBER_A,
      purchaserOverrideId: null,
      vendorAccountId: null,
    };

    const forward = receiptTarget(
      orderInput,
      unrelated,
      14,
      ownership,
      false,
      [],
    );
    const reversed = receiptTarget(
      orderInput,
      [...unrelated].reverse(),
      14,
      ownership,
      false,
      [],
    );
    expect("reason" in forward).toBe(true);
    expect("reason" in reversed).toBe(true);

    // If all 15 lumps together sum to less than the $100 receipt, no subset can match.
    const tinyLumps = Array.from({ length: 15 }, (_, idx) =>
      makeLump(100 + idx, 500n),
    );
    const tinyOutcome = receiptTarget(
      orderInput,
      tinyLumps,
      14,
      ownership,
      false,
      [],
    );
    expect("match" in tinyOutcome && tinyOutcome.match.kind).toBe("create_new");
  });

  it("enforces 60-day ORDER_ID_REUSE_DAYS when linkedPurchaseId is implicit (#6)", () => {
    const oldOrder: OrderPurchaseMatchCandidate = {
      id: "pur-old-reused-ord",
      shortcode: "PUR-OLD60",
      vendorId: VENDOR_ID,
      vendorAccountId: null,
      orderId: "SYN-REUSED-60",
      date: "2026-07-01",
      statedTotal: 10_000n,
      purchaserId: MEMBER_A,
      hasItemizedLines: true,
      isReplaceableLump: false,
      lumpCostMinor: null,
      itemizedTotalMinor: 10_000n,
      settledMinor: 0n,
      allocationTransactionIds: [],
      allocationAccounts: [],
    };
    const baseInput: OrderMatchInput = {
      vendorId: VENDOR_ID,
      canonicalOrderId: "SYN-REUSED-60",
      date: "2026-10-10",
      totalMinor: 10_000n,
      purchaserId: MEMBER_A,
      linkedPurchaseId: oldOrder.id,
      distinctPurchaseIds: new Set(),
    };
    // Implicit link from priorScopeObservations > 60 days old MUST NOT bypass reuse window.
    expect(
      matchOrderToExistingPurchases(
        { ...baseInput, linkedPurchaseIsImplicit: true },
        [oldOrder],
      ).kind,
    ).toBe("create_new");
    // Explicit link still honors the member's choice.
    expect(
      matchOrderToExistingPurchases(
        { ...baseInput, linkedPurchaseIsImplicit: false },
        [oldOrder],
      ).kind,
    ).toBe("existing_order");
  });

  it("refuses merge_bank_into_itemized when isRetirableBankLump is false, while still allowing enrich_bank_purchase", () => {
    const attributedLump: OrderPurchaseMatchCandidate = {
      id: "pur-attr-lump",
      shortcode: "PUR-ATRLMP",
      vendorId: VENDOR_ID,
      vendorAccountId: null,
      orderId: null,
      date: "2026-09-10",
      statedTotal: null,
      purchaserId: MEMBER_A,
      hasItemizedLines: false,
      isReplaceableLump: true,
      isRetirableBankLump: false,
      lumpCostMinor: 4_250n,
      itemizedTotalMinor: null,
      settledMinor: 4_250n,
      allocationTransactionIds: ["tx-attr-1"],
      allocationAccounts: [
        { accountId: "acct-1", storedValue: false, amountMinor: 4_250n },
      ],
    };
    const itemizedOrder: OrderPurchaseMatchCandidate = {
      id: "pur-itemized-surv",
      shortcode: "PUR-ITMSRV",
      vendorId: VENDOR_ID,
      vendorAccountId: VENDOR_ACCOUNT_A,
      orderId: "SYN-ATTR-90",
      date: "2026-09-10",
      statedTotal: 4_250n,
      purchaserId: MEMBER_A,
      hasItemizedLines: true,
      isReplaceableLump: false,
      lumpCostMinor: null,
      itemizedTotalMinor: 4_250n,
      settledMinor: 0n,
      allocationTransactionIds: [],
      allocationAccounts: [],
    };
    const input: OrderMatchInput = {
      vendorId: VENDOR_ID,
      canonicalOrderId: "SYN-ATTR-90",
      date: "2026-09-10",
      totalMinor: 4_250n,
      purchaserId: MEMBER_A,
      linkedPurchaseId: null,
      distinctPurchaseIds: new Set(),
    };
    // Folding onto an already-itemized order would drop beneficiaries -> requires review.
    expect(
      matchOrderToExistingPurchases(input, [itemizedOrder, attributedLump]),
    ).toMatchObject({
      kind: "ambiguous",
      reason: "bank_duplicate_requires_review",
    });
    // Enriching the bank lump directly preserves beneficiaries -> allowed.
    expect(
      matchOrderToExistingPurchases(input, [attributedLump]),
    ).toMatchObject({
      kind: "enrich_bank_purchase",
      purchase: { id: attributedLump.id },
    });
  });
});
