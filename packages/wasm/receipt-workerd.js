import * as bindings from "./receipt/cubby_receipt_bg.js";
import module from "./receipt/cubby_receipt_bg.wasm";
import { createWorkerdWasm } from "./workerd-loader.js";

export const { isWasmInstantiated, getWasmMemoryBytes } = createWorkerdWasm(
  module,
  bindings,
  "./cubby_receipt_bg.js",
);

export * from "./receipt/cubby_receipt_bg.js";
