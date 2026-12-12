import type {
  VendorAccountShortcode,
  VendorShortcode,
} from "@cubby/schemas/identifiers";
import {
  ingestRetailerCaptureInput,
  type IngestRetailerCaptureInput,
  type RetailerPreviewInput,
} from "@cubby/schemas/retailer-capture";
import {
  retailerIntakeExternalKey,
  type RetailerIntakeOrder,
} from "@cubby/schemas/retailer-intake";

type CaptureTarget = {
  vendorShortcode: VendorShortcode;
  vendorName: string;
  vendorAccountShortcode: VendorAccountShortcode;
};

/**
 * The existing retailer capture input for one intake order. Only order facts
 * cross: the client never names a Purchase, Project, trade or Product
 * resolution, and no payment is claimed from an order page, since a retailer
 * may charge one order in several pieces. Charges become their own lines so
 * the extraction's line-sum check still holds against the grand total.
 */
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
        merchant: target.vendorName,
        currency: order.currency,
        printedGrandTotal: order.grandTotal,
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
        payments: [],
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
        totalAmount: order.grandTotal,
      },
    ],
    dateWindowDays: 7,
  };
}
