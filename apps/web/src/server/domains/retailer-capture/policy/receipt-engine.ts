import type { RetailerIntakeOrder } from "@cubby/schemas/retailer-intake";

import { receiptWasm } from "~/server/wasm-receipt";

/**
 * Whether a submitted order may be recorded: its amounts are whole cents, its
 * addresses are in their canonical spelling, and a receipt that must balance
 * (Fresh, Whole Foods, or any order with gift card tender or refunds) adds up
 * to the cent. A marketplace order may still leave a total or line unknown.
 *
 * The answer comes from `crates/cubby-receipt`, the module the Chrome
 * extension's service worker runs before it sends, so both sides hold a
 * receipt back for the same reason.
 */
export function validateReceipt(order: RetailerIntakeOrder): boolean {
  return receiptWasm.receipt_verdict(JSON.stringify(order)) === "";
}

/**
 * Signed whole cents of one printed USD amount (`$1,234.56`, `-$5.99`), or
 * `NaN` for anything else: a bare number, a second sign, parentheses, a
 * currency code, a misplaced separator or other than two decimals.
 */
export function parsePrintedUsd(text: string): number {
  return receiptWasm.receipt_parse_usd(text);
}
