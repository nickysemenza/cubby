/**
 * The service worker's half of reading a receipt.
 *
 * A page function reads the DOM and returns allowlisted order fields. What
 * needs no DOM runs here instead, in the receipt validator Cubby's intake also
 * runs (`@cubby/schemas/receipt-validator`, copied into the build), so the
 * extension holds back exactly the receipts the server would, for the same
 * reason.
 */
import { receiptRefusal } from "@cubby/schemas/receipt-validator";

import type { ExtractionResult } from "./extract-amazon.ts";

/**
 * Passes a page function's result through the shared receipt rules.
 *
 * An accepted receipt comes back as the same object, so its fingerprint is
 * the one the page's reading always had. A receipt that does not add up comes
 * back as a refusal with the reason a page function would give
 * (`unsupported_payment`, `unsupported_currency`, `incomplete_receipt`), or
 * `invalid_receipt` when the result is not an order payload at all.
 */
export function validateReceipt(result: ExtractionResult): ExtractionResult {
  if (!result.ok) return result;
  const reason = receiptRefusal(result.order);
  return reason ? { ok: false, reason } : result;
}
