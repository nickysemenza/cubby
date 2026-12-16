import type {
  BrowserClipBundle,
  BrowserExtractedOrder,
} from "~/server/ai/policy/prompts/browser-clip";

import { orderFromJsonLd } from "../policy/ai-receipt-extraction";

/**
 * A synthetic order model for clips whose page prints its receipt as text:
 * the schema.org Order recorded for the page URL, read with its one printed
 * card payment of the whole total. A page's `paymentMethod` alone never pays
 * an order, so a test that settles a clip prints the payment amount here.
 */
export function printedReceiptReader(
  orders: ReadonlyMap<string, Record<string, unknown>>,
) {
  return async (
    bundle: BrowserClipBundle,
  ): Promise<BrowserExtractedOrder | null> => {
    const node = orders.get(bundle.pageUrl);
    const read = node ? orderFromJsonLd([node]) : null;
    if (!read || read.total === null) return read;
    return {
      ...read,
      tender: "single_payment",
      tenderNotes: [],
      payments: [
        {
          tender: "card",
          label: "https://schema.org/CreditCard",
          amount: read.total,
          cardLastFour: null,
        },
      ],
    };
  };
}
