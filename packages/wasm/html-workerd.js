import * as bindings from "./html/cubby_html_bg.js";
import module from "./html/cubby_html_bg.wasm";
import { createWorkerdWasm } from "./workerd-loader.js";

export const {
  isWasmInstantiated,
  getWasmMemoryBytes,
  getWasmPeakMemoryBytes,
} = createWorkerdWasm(module, bindings, "./cubby_html_bg.js");

export * from "./html/cubby_html_bg.js";
