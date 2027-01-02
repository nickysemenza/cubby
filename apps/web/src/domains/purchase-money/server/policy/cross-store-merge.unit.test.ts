import { describe, expect, it } from "vite-plus/test";

import {
  verifyBankOnlyDonor,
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

describe("verifyBankOnlyDonor", () => {
  it("refuses a missing bookingTransactionCode", () => {
    const input = baseDonor();
    input.expenses[0]!.bookingTransactionCode = null;
    expect(verifyBankOnlyDonor(input)).toEqual({
      ok: false,
      reason: expect.stringMatching(/provenance/i),
    });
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
