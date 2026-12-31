import { describe, expect, it } from "vite-plus/test";

import {
  planCrossStoreSettlement,
  PURCHASE_MERGE_ADJUSTMENT_TOLERANCE_MINOR,
  verifyBankOnlyDonor,
  verifyCrossStoreKeeper,
  type VerifyBankOnlyDonorInput,
} from "./cross-store-merge";

const baseDonor = (): VerifyBankOnlyDonorInput => ({
  shortcode: "PUR-DONOR",
  keeperShortcode: "PUR-KEEP",
  lifecycleDisposition: "active",
  orderId: null,
  hasAcceptedOrderSource: false,
  isMarkedDistinctFromKeeper: false,
  hasUnsupportedDependencies: false,
  allocations: [
    {
      amountMinor: 5000n,
      transaction: {
        id: "tx-1",
        shortcode: "FT-1",
        kind: "purchase",
        status: "posted",
        amount: 5000n,
        postedDate: "2026-09-10",
        transactionDate: "2026-09-10",
        ledgerTransferId: null,
        deletedAt: null,
      },
      account: { kind: "credit_card", deletedAt: null },
      txAllocationCount: 1,
      txAllocationTotalMinor: 5000n,
      isTxMarkedDistinctFromKeeper: false,
      isTxAlreadyOnKeeper: false,
    },
  ],
  expenses: [
    {
      id: "exp-1",
      lineBasis: "allocation",
      lineKind: "principal",
      productId: null,
      projectId: null,
      economicRole: "vendor",
      future: false,
      offsetsExpenseId: null,
      cost: 5000n,
      bookingTransactionCode: "FT-1",
      hasProtectionOrBlockers: false,
    },
  ],
  protectedExpenseIds: new Set(),
});

const settle = (
  overrides: Partial<Parameters<typeof planCrossStoreSettlement>[0]> = {},
) =>
  planCrossStoreSettlement({
    sourceCurrency: null,
    fxStatus: null,
    retainedSpendMinor: 5000n,
    totalBankAllocatedMinor: 5000n,
    alreadyAllocatedStoredValueMinor: 0n,
    recordedStoredValueMinor: 0n,
    storedValueConflicting: false,
    hasPendingBankAllocation: false,
    effectiveDate: "2026-09-10",
    existingAdjustment: null,
    ...overrides,
  });

describe("verifyBankOnlyDonor", () => {
  it("accepts a clean posted bank/card placeholder", () => {
    expect(verifyBankOnlyDonor(baseDonor())).toEqual({ ok: true });
  });

  it("refuses stored_value and cash accounts", () => {
    for (const kind of ["stored_value", "cash"] as const) {
      const input = baseDonor();
      input.allocations[0]!.account.kind = kind;
      expect(verifyBankOnlyDonor(input)).toEqual({
        ok: false,
        reason: expect.stringMatching(/not a bank or card account/i),
      });
    }
  });

  it("refuses missing or mismatched bookingTransactionCode", () => {
    for (const code of [null, "FT-OTHER"]) {
      const input = baseDonor();
      input.expenses[0]!.bookingTransactionCode = code;
      expect(verifyBankOnlyDonor(input)).toEqual({
        ok: false,
        reason: expect.stringMatching(/provenance/i),
      });
    }
  });

  it("refuses pending charges, split transactions, unsupported dependencies, and protected lines", () => {
    const pending = baseDonor();
    pending.allocations[0]!.transaction.status = "pending";
    expect(verifyBankOnlyDonor(pending).ok).toBe(false);

    const split = baseDonor();
    split.allocations[0]!.txAllocationCount = 2;
    expect(verifyBankOnlyDonor(split).ok).toBe(false);

    const deps = baseDonor();
    deps.hasUnsupportedDependencies = true;
    expect(verifyBankOnlyDonor(deps).ok).toBe(false);

    const protectedLine = baseDonor();
    protectedLine.expenses[0]!.hasProtectionOrBlockers = true;
    expect(verifyBankOnlyDonor(protectedLine).ok).toBe(false);

    const distinctOther = baseDonor();
    distinctOther.isMarkedDistinctFromOtherDonor = true;
    expect(verifyBankOnlyDonor(distinctOther).ok).toBe(false);
  });
});

describe("verifyCrossStoreKeeper", () => {
  it("accepts an active priced order with orderId or accepted source", () => {
    expect(
      verifyCrossStoreKeeper({
        shortcode: "PUR-1",
        lifecycleDisposition: "active",
        orderId: "ORD-1",
        hasAcceptedOrderSource: false,
        retainedVendorExpenses: [{ cost: 5000n }],
      }),
    ).toEqual({ ok: true });
    expect(
      verifyCrossStoreKeeper({
        shortcode: "PUR-1",
        lifecycleDisposition: "active",
        orderId: null,
        hasAcceptedOrderSource: true,
        retainedVendorExpenses: [{ cost: 5000n }],
      }),
    ).toEqual({ ok: true });
  });

  it("refuses cancelled, unproven, empty, and unpriced keepers", () => {
    for (const bad of [
      {
        lifecycleDisposition: "cancelled",
        orderId: "ORD-1",
        hasAcceptedOrderSource: true,
        retainedVendorExpenses: [{ cost: 5000n }],
      },
      {
        lifecycleDisposition: "active",
        orderId: null,
        hasAcceptedOrderSource: false,
        retainedVendorExpenses: [{ cost: 5000n }],
      },
      {
        lifecycleDisposition: "active",
        orderId: "ORD-1",
        hasAcceptedOrderSource: false,
        retainedVendorExpenses: [],
      },
      {
        lifecycleDisposition: "active",
        orderId: "ORD-1",
        hasAcceptedOrderSource: false,
        retainedVendorExpenses: [{ cost: null }],
      },
    ]) {
      expect(verifyCrossStoreKeeper({ shortcode: "PUR-1", ...bad }).ok).toBe(
        false,
      );
    }
  });
});

describe("planCrossStoreSettlement", () => {
  it("uses RECONCILIATION_TOLERANCE ($0.01) for USD orders", () => {
    expect(PURCHASE_MERGE_ADJUSTMENT_TOLERANCE_MINOR).toBe(1n);
    expect(settle({ totalBankAllocatedMinor: 5001n })).toMatchObject({
      ok: true,
      mode: "usd",
      adjustment: { action: "create", deltaMinor: 1n },
    });
    expect(settle({ totalBankAllocatedMinor: 5002n }).ok).toBe(false);
  });

  it("allows a pending charge only when total matches exactly, never with an adjustment", () => {
    expect(
      settle({
        retainedSpendMinor: 10000n,
        totalBankAllocatedMinor: 10000n,
        hasPendingBankAllocation: true,
      }),
    ).toMatchObject({
      ok: true,
      mode: "usd",
      adjustment: { action: "none", deltaMinor: 0n },
    });
    expect(
      settle({
        retainedSpendMinor: 10000n,
        totalBankAllocatedMinor: 10001n,
        hasPendingBankAllocation: true,
      }),
    ).toEqual({
      ok: false,
      reason: expect.stringMatching(/still pending/i),
    });
  });

  it("accepts balanced post-snap non-manual foreign orders without adjustment and refuses mismatched totals", () => {
    expect(
      settle({
        sourceCurrency: "EUR",
        fxStatus: "settled",
        retainedSpendMinor: 5620n,
        totalBankAllocatedMinor: 5620n,
      }),
    ).toMatchObject({
      ok: true,
      mode: "fx_snap",
      adjustment: { action: "none", deltaMinor: 0n },
    });
    expect(
      settle({
        sourceCurrency: "EUR",
        fxStatus: "estimated",
        retainedSpendMinor: 5500n,
        totalBankAllocatedMinor: 5620n,
      }),
    ).toEqual({
      ok: false,
      reason: expect.stringMatching(/final spending.*does not match payments/i),
    });
  });

  it("uses isWithinForeignFxTolerance for manual foreign orders", () => {
    expect(
      settle({
        sourceCurrency: "EUR",
        fxStatus: "manual",
        retainedSpendMinor: 5500n,
        totalBankAllocatedMinor: 5620n,
      }),
    ).toMatchObject({
      ok: true,
      mode: "foreign_manual",
      adjustment: { action: "create", deltaMinor: 120n },
    });
    expect(
      settle({
        sourceCurrency: "EUR",
        fxStatus: "manual",
        retainedSpendMinor: 5500n,
        totalBankAllocatedMinor: 6000n,
      }).ok,
    ).toBe(false);
  });

  it("refuses updating or retiring a protected existing adjustment", () => {
    expect(
      settle({
        existingAdjustment: {
          id: "exp-adj",
          shortcode: "EXP-ADJ",
          cost: 1n,
          protected: true,
        },
      }),
    ).toEqual({
      ok: false,
      reason: expect.stringMatching(/attachments or attributions/i),
    });
  });
});
