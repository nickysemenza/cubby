import * as bindings from "./recipebridge/recipebridge_bg.js";
import module from "./recipebridge/recipebridge_bg.wasm";
import { createWorkerdWasm } from "./workerd-loader.js";

export const {
  isWasmInstantiated,
  getWasmMemoryBytes,
  getWasmPeakMemoryBytes,
} = createWorkerdWasm(module, bindings, "./recipebridge_bg.js");

export * from "./recipebridge/recipebridge_bg.js";
