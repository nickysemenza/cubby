import * as captureModule from "@cubby/recipebridge/capture";

import { instrumentWasm, type ImmutableWasm } from "~/lib/wasm-runtime";
import { registerWasmModuleTelemetry } from "~/server/wasm-telemetry";

registerWasmModuleTelemetry("capture", captureModule);

const captureInstance = {
  detect_settlement_cues: captureModule.detect_settlement_cues,
  extract_order_numbers: captureModule.extract_order_numbers,
  inspect_page_bundle: captureModule.inspect_page_bundle,
  normalize_order_key: captureModule.normalize_order_key,
  receipt_fingerprint: captureModule.receipt_fingerprint,
  redact_text: captureModule.redact_text,
  sanitize_url: captureModule.sanitize_url,
  scrub_json_ld: captureModule.scrub_json_ld,
  scrub_open_graph: captureModule.scrub_open_graph,
};

/**
 * Browser Companion post-DOM capture logic (`cubby-capture`), the same
 * module the Chrome extension's service worker runs, lazily instantiated on
 * first call.
 */
export const captureWasm: ImmutableWasm<typeof captureInstance> =
  instrumentWasm(captureInstance);
