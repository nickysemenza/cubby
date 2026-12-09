import * as bindings from "./media/cubby_media_bg.js";
import module from "./media/cubby_media_bg.wasm";
import { createWorkerdWasm } from "./workerd-loader.js";

export const { isWasmInstantiated, getWasmMemoryBytes } = createWorkerdWasm(
  module,
  bindings,
  "./cubby_media_bg.js",
);

export * from "./media/cubby_media_bg.js";
