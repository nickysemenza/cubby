import * as captureModule from "@cubby/recipebridge/capture";

import { instrumentWasm, type ImmutableWasm } from "~/lib/wasm-runtime";
import { registerWasmModuleTelemetry } from "~/server/wasm-telemetry";

registerWasmModuleTelemetry("capture", captureModule);

const captureInstance = {
  inspect_page_bundle: captureModule.inspect_page_bundle,
  detect_settlement_cues: captureModule.detect_settlement_cues,
};

/**
 * Browser Companion post-DOM capture logic (`cubby-capture`), the same
 * module the Chrome extension's service worker runs, lazily instantiated on
 * first call.
 */
export const captureWasm: ImmutableWasm<typeof captureInstance> =
  instrumentWasm(captureInstance);
