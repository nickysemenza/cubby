import * as instance from "@cubby/recipebridge";

import { instrumentWasm, type ImmutableWasm } from "~/lib/wasm-runtime";

/** Common capabilities available in both browser and Worker builds. */
export const wasm: ImmutableWasm<typeof instance> = instrumentWasm(instance);

/** Unknown units are not classified by the engine. */
export function unitKindOrNull(unit: string): string | null {
  return wasm.unit_kind(unit) ?? null;
}

/** Cheap formatters bypass tracing and JSON-keyed memoization. */
export const wasmFormat = {
  format_compact_estimate: instance.format_compact_estimate,
  format_estimate: instance.format_estimate,
  format_kcal: instance.format_kcal,
};
