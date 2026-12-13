import { z } from "zod";

import type { AiChatRequest } from "~/server/ai/policy/feature-identity";

/**
 * Tier-2 extraction for the Browser Companion clipper: one compact page
 * bundle (cleaned visible text and tables, already stripped of inputs and
 * tokens) in, one structured order or product out. Every field is nullable so
 * the model abstains instead of guessing; the server's own conservation and
 * corroboration gates decide what is booked.
 */

export const browserExtractedOrderSchema = z.object({
  orderId: z.string().nullable(),
  /** ISO calendar day the order was placed. */
  orderedAt: z.string().nullable(),
  merchantName: z.string().nullable(),
  /** The ISO 4217 code the page prints or states; null when not shown. */
  currency: z.string().nullable(),
  /** The printed grand total, in dollars. */
  total: z.number().nullable(),
  lines: z.array(
    z.object({
      title: z.string(),
      quantity: z.number().nullable(),
      /** Printed line total (unit price × quantity), in dollars. */
      amount: z.number().nullable(),
      sku: z.string().nullable(),
    }),
  ),
  charges: z.array(
    z.object({
      kind: z.enum(["shipping", "tax", "discount", "fee", "tip"]),
      label: z.string(),
      /** Signed: discounts are negative. */
      amount: z.number(),
    }),
  ),
  /** Tender other than one card: gift cards, points, store credit, pending refunds. */
  tenderNotes: z.array(z.string()),
  /**
   * How the order was paid, as printed: `single_payment` only when the page
   * shows exactly one card or bank payment covering the grand total;
   * `split_or_stored_value` for gift cards, points, store credit or more than
   * one payment; `not_printed` when the page does not show the payment.
   */
  tender: z.enum(["single_payment", "split_or_stored_value", "not_printed"]),
  confidence: z.enum(["high", "medium", "low"]),
  warnings: z.array(z.string()),
});
export type BrowserExtractedOrder = z.infer<typeof browserExtractedOrderSchema>;

export const browserExtractedProductSchema = z.object({
  title: z.string().nullable(),
  brand: z.string().nullable(),
  variant: z.string().nullable(),
  price: z.number().nullable(),
  currency: z.string().nullable(),
  identifiers: z.array(
    z.object({
      kind: z.enum(["asin", "gtin", "upc", "ean", "isbn", "mpn", "sku"]),
      value: z.string(),
    }),
  ),
  confidence: z.enum(["high", "medium", "low"]),
});
export type BrowserExtractedProduct = z.infer<
  typeof browserExtractedProductSchema
>;

export type BrowserClipBundle = {
  pageUrl: string;
  title: string;
  compactText: string;
  tables: string;
};

const bundleMessage = (bundle: BrowserClipBundle) =>
  JSON.stringify({
    pageUrl: bundle.pageUrl,
    title: bundle.title,
    text: bundle.compactText,
    tables: bundle.tables,
  });

export function browserOrderExtractionRequest(
  bundle: BrowserClipBundle,
): AiChatRequest {
  return {
    systemPrompts: [
      "Extract the one order or receipt shown on this retailer page. Copy amounts exactly as printed, in dollars. Each line amount is the printed line total. Report shipping, tax, discounts (negative), fees and tips as charges, never as lines. Report gift cards, points, store credit, split tenders or pending refunds in tenderNotes. Set tender to single_payment only when the page prints exactly one card or bank payment covering the grand total, split_or_stored_value when gift cards, points, store credit or several payments apply, and not_printed otherwise. Set currency to the ISO 4217 code only when the page prints or states it. Use null for anything not printed; never compute or invent a value. Set confidence high only when the order number, date, every line amount and the grand total are printed and legible. List anything uncertain in warnings.",
    ],
    messages: [{ role: "user", content: bundleMessage(bundle) }],
  };
}

export function browserProductExtractionRequest(
  bundle: BrowserClipBundle,
): AiChatRequest {
  return {
    systemPrompts: [
      "Extract the one product this retail page sells: its title as listed, brand, the selected variant (size, color or count), the current price in dollars, and any printed identifiers (ASIN, GTIN/UPC/EAN, ISBN, MPN, SKU). Use null for anything not shown; never invent an identifier.",
    ],
    messages: [{ role: "user", content: bundleMessage(bundle) }],
  };
}
