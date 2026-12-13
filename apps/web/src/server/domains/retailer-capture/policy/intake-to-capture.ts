import type {
  VendorAccountShortcode,
  VendorShortcode,
} from "@cubby/schemas/identifiers";
import { receiptRefusal } from "@cubby/schemas/receipt-validator";
import {
  ingestRetailerCaptureInput,
  type IngestRetailerCaptureInput,
  type RetailerPreviewInput,
} from "@cubby/schemas/retailer-capture";
import {
  retailerIntakeExternalKey,
  retailerIntakeSubmission,
  type RetailerIntakeOrder,
} from "@cubby/schemas/retailer-intake";

// The shared schema owns the wire format. Run the same receipt arithmetic
// here as in Chrome, even if the submitting client skipped its own checks.
export const verifiedReceiptSubmission = retailerIntakeSubmission.superRefine(
  ({ order }, context) => {
    const refusal = receiptRefusal(order);
    if (refusal)
      context.addIssue({
        code: "custom",
        path: ["order"],
        message: `Receipt amounts or product identifiers could not be verified (${refusal}).`,
        params: { refusal },
      });
  },
);

type CaptureTarget = {
  vendorShortcode: VendorShortcode;
  vendorName: string;
  vendorAccountShortcode: VendorAccountShortcode;
};

// The printed amount due is net of stored value. Keep the goods at gross
// and avoid guessing a card or shipment split for the outstanding amount.
function grossTotal(order: RetailerIntakeOrder) {
  return order.giftCardApplied && order.grandTotal !== null
    ? (Math.round(order.grandTotal * 100) +
        Math.round(order.giftCardApplied * 100)) /
        100
    : order.grandTotal;
}

export function captureInputFromIntake(
  order: RetailerIntakeOrder,
  target: CaptureTarget,
): IngestRetailerCaptureInput {
  return ingestRetailerCaptureInput.parse({
    orders: [
      {
        vendorId: target.vendorShortcode,
        vendorAccountId: target.vendorAccountShortcode,
        source: {
          externalKey: retailerIntakeExternalKey(order.retailer, order.orderId),
        },
        orderId: order.orderId,
        orderedAt: order.orderedAt,
        merchant: new URL(order.pageUrl).pathname.startsWith("/uff/")
          ? "Amazon Fresh"
          : target.vendorName,
        currency: order.currency,
        printedGrandTotal: grossTotal(order),
        lines: [
          ...order.lines.map((line) => ({
            title: line.unit
              ? `${line.title} (${line.quantity} ${line.unit})`
              : line.title,
            amount: line.amount,
            lineKind: "principal" as const,
            quantity: line.quantity,
            ...(line.productUrl ? { productUrl: line.productUrl } : {}),
            ...(line.imageUrl ? { imageUrl: line.imageUrl } : {}),
            ...(line.seller ? { seller: line.seller } : {}),
          })),
          ...order.charges.map((charge) => ({
            title: charge.label,
            amount: charge.amount,
            lineKind: charge.kind,
          })),
        ],
        payments: order.giftCardApplied
          ? [
              {
                amount: order.giftCardApplied,
                tender: "stored_value",
                description: "Gift card applied",
              },
              ...(order.grandTotal
                ? [{ amount: order.grandTotal, tender: "unknown" }]
                : []),
            ]
          : [],
        ...(order.giftCardRefunds
          ? { storedValueRefunds: order.giftCardRefunds }
          : {}),
      },
    ],
  });
}

/** The existing set-based preview for the same order, read before ingest. */
export function previewInputFromIntake(
  order: RetailerIntakeOrder,
  target: CaptureTarget,
): RetailerPreviewInput {
  return {
    orders: [
      {
        vendorId: target.vendorShortcode,
        vendorAccountId: target.vendorAccountShortcode,
        orderId: order.orderId,
        externalKey: retailerIntakeExternalKey(order.retailer, order.orderId),
        orderedAt: order.orderedAt,
        totalAmount: grossTotal(order),
      },
    ],
    dateWindowDays: 7,
  };
}
