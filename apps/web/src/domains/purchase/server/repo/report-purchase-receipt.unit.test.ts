import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import { describe, expect, it } from "vite-plus/test";

import {
  buildPurchaseReceiptPresentation,
  formatReceiptGapSummary,
} from "./report-purchase-receipt";

describe("report-purchase-receipt", () => {
  it("partitions principal items and adjustments, formats gaps, categories, totals, and payment/shipping status", () => {
    const receipt = buildPurchaseReceiptPresentation({
      purchaseId: parseShortcodeFor("purchase", "PUR-4K7M"),
      purchaseDate: "2026-09-20",
      statedTotal: 25.0,
      expenseTotal: 23.5,
      expenseCount: 2,
      unpricedExpenseCount: 0,
      incurredExpenseCount: 2,
      unpricedIncurredExpenseCount: 0,
      reconciliation: "mismatch",
      financialReconciliation: {
        status: "match",
        postedTotal: 25.0,
        projectedTotal: 25.0,
        postedRefundTotal: 0,
        expectedRemainder: 0,
        delta: 1.5,
        transactionCount: 1,
        bankTransactionCount: 1,
        postedTransactionCount: 1,
        outstandingTransactionCount: 0,
      },
      effectiveDeliveryStatus: "delivered",
      hasShipments: true,
      expenses: [
        {
          id: "EXP-2A3B",
          name: "Sales tax",
          cost: 2.0,
          lineKind: "tax",
          date: "2026-09-20",
          future: false,
          printedQuantity: null,
          productQuantity: null,
          productQuantityUnit: null,
          product: null,
          project: null,
          spendingCategoryName: null,
          spendingCategorySuggested: false,
          spendingCategoryAllocations: [],
          expenseGaps: [],
          productGaps: [],
        },
        {
          id: "EXP-3A4B",
          name: "Recycled sketchbook",
          cost: 21.5,
          lineKind: "principal",
          date: "2026-09-20",
          future: false,
          printedQuantity: 2,
          productQuantity: null,
          productQuantityUnit: null,
          product: { id: "PRD-9K2M", name: "Recycled sketchbook" },
          project: null,
          spendingCategoryName: "Art supplies",
          spendingCategorySuggested: true,
          spendingCategoryAllocations: [],
          expenseGaps: [],
          productGaps: [
            {
              check: "product_brand",
              facet: "identity",
              kind: "missing",
              message: "Brand is missing.",
              targetType: "product",
              targetId: "PRD-9K2M",
            },
            {
              check: "product_image",
              facet: "content",
              kind: "missing",
              message: "Photo is missing.",
              targetType: "product",
              targetId: "PRD-9K2M",
            },
          ],
        },
      ],
    });

    expect(receipt.items).toHaveLength(1);
    expect(receipt.adjustments).toHaveLength(1);
    expect(receipt.items[0]?.product?.shortenedLabel).toBe("Product");
    expect(receipt.items[0]?.quantityLabel).toBe("2");
    expect(receipt.items[0]?.categories[0]?.label).toBe(
      "Art supplies · Suggested",
    );
    expect(receipt.items[0]?.gapSummary).toBe("Missing brand and photo");
    expect(receipt.totals.expenseTotalLabel).toBe("Expense lines");
    expect(receipt.totals.varianceTone).toBe("warning");
    expect(receipt.totals.varianceLabel).toBe("$1.50 short of stated total");
    expect(receipt.payment.statusLabel).toBe("Settled");
    expect(receipt.payment.matchedBankPayments).toBe(25);
    expect(receipt.shipping.statusLabel).toBe("Delivered");
    expect(receipt.blocks.some((b) => b.kind === "stats")).toBe(true);
    expect(
      receipt.blocks.some(
        (b) => b.kind === "records" && b.key === "receipt-adjustments",
      ),
    ).toBe(true);
  });

  it("handles no payment found and unpriced lines", () => {
    const receipt = buildPurchaseReceiptPresentation({
      purchaseId: parseShortcodeFor("purchase", "PUR-4K7N"),
      purchaseDate: "2026-09-20",
      statedTotal: null,
      expenseTotal: 10,
      expenseCount: 2,
      unpricedExpenseCount: 1,
      incurredExpenseCount: 2,
      unpricedIncurredExpenseCount: 1,
      reconciliation: "unknown",
      financialReconciliation: {
        status: "unknown",
        postedTotal: 0,
        projectedTotal: 0,
        postedRefundTotal: 0,
        expectedRemainder: 10,
        delta: -10,
        transactionCount: 0,
        bankTransactionCount: 0,
        postedTransactionCount: 0,
        outstandingTransactionCount: 0,
      },
      effectiveDeliveryStatus: null,
      hasShipments: false,
      expenses: [],
    });

    expect(receipt.totals.expenseTotalLabel).toBe("Priced lines subtotal");
    expect(receipt.totals.unpricedLineNote).toBe("1 expense line unpriced");
    expect(receipt.payment.hasNoPaymentFound).toBe(true);
    expect(receipt.payment.statusLabel).toBe("No payment found");
    expect(receipt.shipping.statusLabel).toBe("No shipment linked");
  });

  it("formats distinct missing facts and extra record gaps", () => {
    expect(
      formatReceiptGapSummary([
        { missingFact: "brand", message: "Brand is missing." },
        { missingFact: null, message: "Custom gap." },
      ]),
    ).toBe("Missing brand · +1");
  });

  it("leaves defect checks out of missing-fact labels so they format as record gaps", () => {
    const receipt = buildPurchaseReceiptPresentation({
      purchaseId: parseShortcodeFor("purchase", "PUR-4K7P"),
      purchaseDate: "2026-09-20",
      statedTotal: 15,
      expenseTotal: 15,
      expenseCount: 2,
      unpricedExpenseCount: 0,
      incurredExpenseCount: 2,
      unpricedIncurredExpenseCount: 0,
      reconciliation: "match",
      financialReconciliation: null,
      effectiveDeliveryStatus: null,
      hasShipments: false,
      expenses: [
        {
          id: "EXP-5A6B",
          name: "Orphaned widget",
          cost: 10,
          lineKind: "principal",
          date: "2026-09-20",
          future: false,
          printedQuantity: 1,
          productQuantity: null,
          productQuantityUnit: null,
          product: { id: "PRD-7K2M", name: "Orphaned widget" },
          project: null,
          spendingCategoryName: null,
          spendingCategorySuggested: false,
          spendingCategoryAllocations: [],
          expenseGaps: [],
          productGaps: [
            {
              check: "product_orphaned",
              facet: "linkage",
              kind: "defect",
              message: "Product is not used anywhere.",
              targetType: "product",
              targetId: "PRD-7K2M",
            },
          ],
        },
        {
          id: "EXP-6A7B",
          name: "Mislabeled line",
          cost: 5,
          lineKind: "principal",
          date: "2026-09-20",
          future: false,
          printedQuantity: 1,
          productQuantity: null,
          productQuantityUnit: null,
          product: null,
          project: null,
          spendingCategoryName: null,
          spendingCategorySuggested: false,
          spendingCategoryAllocations: [],
          expenseGaps: [
            {
              check: "expense_label",
              facet: "identity",
              kind: "defect",
              message: "Line description needs review.",
              targetType: "expense",
              targetId: "EXP-6A7B",
            },
          ],
          productGaps: [],
        },
      ],
    });

    expect(receipt.items[0]?.productGaps[0]?.missingFact).toBeNull();
    expect(receipt.items[0]?.gapSummary).toBe("1 record gap");
    expect(receipt.items[1]?.expenseGaps[0]?.missingFact).toBeNull();
    expect(receipt.items[1]?.gapSummary).toBe("1 record gap");
  });
});
