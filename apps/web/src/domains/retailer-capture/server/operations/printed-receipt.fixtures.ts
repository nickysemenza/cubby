import type { BrowserExtractedOrder } from "~/server/ai/policy/prompts/browser-clip";

import { orderFromJsonLd } from "../policy/ai-receipt-extraction";

/**
 * A synthetic reading of a page that prints the order of a schema.org node as
 * text, with its one card payment of the whole total. Markup never says what
 * was paid, so a receipt that settles is paid here, unless `isPaid` is false.
 */
export function printedReceipt(
  node: Record<string, unknown>,
  isPaid = true,
): BrowserExtractedOrder {
  const order = orderFromJsonLd([node])!;
  return {
    ...order,
    subtotal: null,
    lines: order.lines.map((line) => ({
      ...line,
      unit: null,
      unitPrice: null,
      sku: null,
      sourceBlockIds: [],
      productLinkId: null,
      imageId: null,
    })),
    charges: [],
    refunds: [],
    tender: isPaid ? "single_payment" : "not_printed",
    tenderNotes: [],
    payments: isPaid
      ? [
          {
            tender: "card",
            label: "https://schema.org/CreditCard",
            amount: order.total,
            cardLastFour: null,
          },
        ]
      : [],
    confidence: "high",
    warnings: [],
  };
}

/** Reads each clip's page by the order recorded for its address. */
export const printedReceiptReader =
  (orders: ReadonlyMap<string, Record<string, unknown>>) =>
  async ({ pageUrl }: { pageUrl: string }) => {
    const node = orders.get(pageUrl);
    return node ? printedReceipt(node) : null;
  };
