import * as receiptModule from "@cubby/recipebridge/receipt";

import { instrumentWasm, type ImmutableWasm } from "~/lib/wasm-runtime";
import { registerWasmModuleTelemetry } from "~/server/wasm-telemetry";

registerWasmModuleTelemetry("receipt", receiptModule);

const receiptInstance = {
  receipt_parse_usd: receiptModule.receipt_parse_usd,
  receipt_verdict: receiptModule.receipt_verdict,
};

/**
 * Retailer receipt parsing (`cubby-receipt`), lazily instantiated on first
 * call. The Chrome extension's service worker runs this same binary.
 */
export const receiptWasm: ImmutableWasm<typeof receiptInstance> =
  instrumentWasm(receiptInstance);
