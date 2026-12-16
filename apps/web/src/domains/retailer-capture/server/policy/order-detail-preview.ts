import {
  receiptPreview,
  type OrderDetailEvidence,
} from "@cubby/schemas/browser-repair";

import type { BrowserExtractedOrder } from "~/server/ai/policy/prompts/browser-clip";

import {
  conservationRefusal,
  normalizeCountedLineAmounts,
} from "./ai-receipt-extraction";

/** The reader interprets the evidence. Only independently corroborated
 * amounts and product identifiers belong in a retained preview. */
export function verifiedOrderPreview(
  evidence: OrderDetailEvidence,
  extracted: BrowserExtractedOrder | null,
) {
  const order = extracted && normalizeCountedLineAmounts(extracted);
  if (
    !order ||
    evidence.summary.some((x) =>
      /^(?:refund|discount|gift card|fee|promotion|credit)/iu.test(x),
    ) ||
    order.orderId !== evidence.orderNumber ||
    order.currency !== "USD" ||
    order.total === null ||
    order.confidence !== "high" ||
    order.refunds.length ||
    order.tenderNotes.length ||
    order.warnings.length ||
    order.payments.length ||
    order.tender !== "not_printed" ||
    order.lines.length !== evidence.items.length ||
    order.charges.some((c) => c.kind !== "tax" && c.amount !== 0) ||
    conservationRefusal(order)
  )
    return;
  const tax = order.charges.reduce(
    (sum, c) => sum + Math.round(c.amount * 100),
    0,
  );
  const printed = (label: RegExp, minor: number) => {
    const matches = evidence.summary.filter((s) => label.test(s));
    return (
      matches.length === 1 &&
      matches[0]?.replaceAll(",", "").endsWith("$" + (minor / 100).toFixed(2))
    );
  };
  const totalMinor = Math.round(order.total * 100);
  if (
    !printed(/^grand total/iu, totalMinor) ||
    !printed(/^estimated tax/iu, tax) ||
    !printed(/^item\(s\) subtotal/iu, totalMinor - tax)
  )
    return;
  const lines = evidence.items.map((item) => {
    const line = order.lines.find((l) => l.title === item.asin);
    if (
      !line ||
      !line.unitPrice ||
      line.quantity !== Number(item.quantity || 1) ||
      "$" + line.unitPrice.toFixed(2) !== item.price.replaceAll(",", "") ||
      Math.round(line.unitPrice * 100) * line.quantity !==
        Math.round((line.amount ?? 0) * 100)
    )
      return null;
    return {
      title: item.asin,
      asin: item.asin,
      quantity: line.quantity,
      unitMinor: Math.round(line.unitPrice * 100),
    };
  });
  const receipt = receiptPreview.safeParse({
    orderNumber: evidence.orderNumber,
    currency: "USD",
    totalMinor,
    taxMinor: tax,
    lines,
  });
  return receipt.success ? receipt.data : undefined;
}
