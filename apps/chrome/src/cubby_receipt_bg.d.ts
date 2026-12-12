/**
 * The part of `cubby-receipt`'s wasm-bindgen glue the extension calls.
 * `scripts/build.ts` copies the generated `cubby_receipt_bg.js` and its binary
 * from `packages/wasm/receipt/` into the unpacked extension.
 */
export function receipt_verdict(order_json: string): string;
export function receipt_parse_usd(text: string): number;
export function __wbg_set_wasm(exports: WebAssembly.Exports): void;
