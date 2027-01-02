import * as bindings from "./capture/cubby_capture_bg.js";
import module from "./capture/cubby_capture_bg.wasm";
import { createWorkerdWasm } from "./workerd-loader.js";

export const {
  isWasmInstantiated,
  getWasmMemoryBytes,
  getWasmPeakMemoryBytes,
} = createWorkerdWasm(module, bindings, "./cubby_capture_bg.js");

export * from "./capture/cubby_capture_bg.js";
