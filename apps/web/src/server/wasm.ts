import * as instance from "@cubby/recipebridge";

import { instrumentWasm, type ImmutableWasm } from "~/lib/wasm-runtime";
import { registerWasmModuleTelemetry } from "~/server/wasm-telemetry";

registerWasmModuleTelemetry("recipebridge", instance);

/** Unified core WASM surface (shared binary with browser; lazy in workerd). */
export const wasm: ImmutableWasm<typeof instance> = instrumentWasm(instance);

/** Server-only cheap formatters bypassing tracing/memoization. */
export const wasmServerFormat = {
  format_number: instance.format_number,
};
