import * as instance from "@cubby/recipebridge";
import { registerScrubBackend } from "@cubby/worker-tracing/scrub-error-message";

import { instrumentWasm, type ImmutableWasm } from "~/lib/wasm-runtime";
import { registerWasmModuleTelemetry } from "~/server/wasm-telemetry";

registerWasmModuleTelemetry("recipebridge", instance);

/** Unified core WASM surface (shared binary with browser; lazy in workerd). */
export const wasm: ImmutableWasm<typeof instance> = instrumentWasm(instance);

/** Server-only cheap formatters bypassing tracing/memoization. */
export const wasmServerFormat = {
  format_number: instance.format_number,
};

// Route Worker diagnostic/error scrubbing through Rust's linear-time regex
// engine (`recipebridge::scrub`) once WASM is already instantiated, so logging
// never triggers cold-start WASM instantiation on unrelated Worker paths and
// automatically falls back to TS on any trap.
const checkWasmInstantiated: unknown = Reflect.get(
  instance,
  "isWasmInstantiated",
);
registerScrubBackend({
  isReady: () => {
    if (typeof checkWasmInstantiated === "function") {
      return Boolean(Reflect.apply(checkWasmInstantiated, undefined, []));
    }
    return true;
  },
  isCredentialProperty: instance.is_credential_property,
  redactQueryString: instance.redact_query_string,
  redactUrlQueryParts: instance.redact_url_query_parts,
  scrubCredentialValues: instance.scrub_credential_values,
  scrubErrorMessage: instance.scrub_error_message,
});
