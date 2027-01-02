import { describe, expect, it } from "vite-plus/test";

import {
  emptyFinancialTransactionForm,
  financialTransactionFormSchema,
  normalizeFinancialTransactionForm,
} from "./financial-transaction-form";

describe("financial transaction form", () => {
  it("requires a date when status is posted", () => {
    const result = financialTransactionFormSchema.safeParse({
      ...emptyFinancialTransactionForm,
      accountId: "FAC-2222",
      amount: 10,
      status: "posted",
    });

    expect(result.success).toBe(false);
    expect(result.error?.issues).toContainEqual(
      expect.objectContaining({ path: ["postedDate"] }),
    );
  });

  it("accepts cleared dates for pending transactions", () => {
    const values = financialTransactionFormSchema.parse({
      ...emptyFinancialTransactionForm,
      accountId: "FAC-2222",
      amount: 10,
      transactionDate: null,
      postedDate: null,
    });

    expect(normalizeFinancialTransactionForm(values)).toMatchObject({
      transactionDate: null,
      postedDate: null,
    });
  });

  it("accepts a transaction-only date when status is posted", () => {
    const values = financialTransactionFormSchema.parse({
      ...emptyFinancialTransactionForm,
      accountId: "FAC-2222",
      amount: 10,
      status: "posted",
      postedDate: null,
      transactionDate: "2026-05-04",
    });

    expect(normalizeFinancialTransactionForm(values)).toMatchObject({
      postedDate: null,
      status: "posted",
      transactionDate: "2026-05-04",
    });
  });

  it("normalizes nullable text and drops incomplete evidence pairs", () => {
    expect(
      normalizeFinancialTransactionForm({
        ...emptyFinancialTransactionForm,
        accountId: "FAC-2222",
        amount: 10,
        purchaseId: "  ",
        merchant: " Hardware Store ",
        sourceRefs: [
          { source: " statement ", externalId: " tx-1 " },
          { source: "statement", externalId: "" },
        ],
      }),
    ).toMatchObject({
      purchaseId: null,
      merchant: "Hardware Store",
      sourceRefs: [{ source: "statement", externalId: "tx-1" }],
    });
  });
  it("accepts cleared canonical text controls and normalizes them without throwing", () => {
    const values = financialTransactionFormSchema.parse({
      ...emptyFinancialTransactionForm,
      accountId: "FAC-2222",
      amount: 12.34,
      merchant: null,
      rawDescription: null,
      sourceCategory: null,
      notes: null,
    });
    expect(normalizeFinancialTransactionForm(values)).toMatchObject({
      merchant: null,
      rawDescription: null,
      sourceCategory: null,
      notes: null,
    });
  });

  it("keeps expectedPurchaseRevision only when linked to a purchase", () => {
    expect(
      normalizeFinancialTransactionForm({
        ...emptyFinancialTransactionForm,
        accountId: "FAC-2222",
        purchaseId: "PUR-2345",
        amount: 15,
        expectedPurchaseRevision: " 1.rev-abc ",
      }),
    ).toMatchObject({
      purchaseId: "PUR-2345",
      expectedPurchaseRevision: "1.rev-abc",
    });

    const unlinked = normalizeFinancialTransactionForm({
      ...emptyFinancialTransactionForm,
      accountId: "FAC-2222",
      purchaseId: "   ",
      amount: 15,
      expectedPurchaseRevision: "1.rev-abc",
    });
    expect(unlinked.purchaseId).toBeNull();
    expect(unlinked).not.toHaveProperty("expectedPurchaseRevision");
  });
});
