/**
 * The service worker's half of reading a receipt.
 *
 * A page function reads the DOM and returns allowlisted order fields; it
 * cannot call WebAssembly. What needs no DOM runs here instead, in the
 * `cubby-receipt` Rust module (`crates/cubby-receipt`): the arithmetic that
 * decides whether a receipt may be sent, and printed USD amounts. The server
 * runs the same binary, so the extension holds back exactly the receipts the
 * server would, for the same reason.
 *
 * `scripts/build.ts` copies the module's glue and binary next to this file.
 */
import * as glue from "./cubby_receipt_bg.js";
import type { ExtractionResult } from "./extract-amazon.ts";

let loading: Promise<void> | undefined;

/** Instantiate once per worker lifetime; a failed load is retried next call. */
function ready(): Promise<void> {
  loading ??= (async () => {
    const response = await fetch(
      new URL("./cubby_receipt_bg.wasm", import.meta.url),
    );
    if (!response.ok) throw new Error("receipt engine missing from build");
    const { instance } = await WebAssembly.instantiate(
      await response.arrayBuffer(),
      { "./cubby_receipt_bg.js": { ...glue } },
    );
    glue.__wbg_set_wasm(instance.exports);
    const start = instance.exports["__wbindgen_start"];
    if (typeof start === "function") start();
  })().catch((error: unknown) => {
    loading = undefined;
    throw error;
  });
  return loading;
}

/**
 * Passes a page function's result through the shared receipt rules.
 *
 * An accepted receipt comes back as the same object, so its fingerprint is
 * the one the page's reading always had. A receipt that does not add up comes
 * back as a refusal with the reason a page function would give
 * (`unsupported_payment`, `unsupported_currency`, `incomplete_receipt`), or
 * `invalid_receipt` when the result is not an order payload at all. Rejects
 * when the engine cannot load, so nothing unchecked is ever sent.
 */
export async function validateReceipt(
  result: ExtractionResult,
): Promise<ExtractionResult> {
  if (!result.ok) return result;
  await ready();
  const reason = glue.receipt_verdict(JSON.stringify(result.order));
  return reason ? { ok: false, reason } : result;
}

/**
 * Signed whole cents of one printed USD amount (`$1,234.56`, `-$5.99`), or
 * `NaN` for anything else: a bare number, a second sign, parentheses, a
 * currency code, a misplaced separator or other than two decimals.
 */
export async function parsePrintedUsd(text: string): Promise<number> {
  await ready();
  return glue.receipt_parse_usd(text);
}
