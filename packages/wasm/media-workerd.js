import * as bindings from "./media/cubby_media_bg.js";
import module from "./media/cubby_media_bg.wasm";
import { createWorkerdWasm } from "./workerd-loader.js";

// A JPEG/WebP render probe can grow linear memory to 48 MiB; past 16 MiB the
// instance is dropped after the call instead of pinning that buffer in a
// 128 MiB isolate. Steady-state calls stay well under it and keep their instance.
const media = createWorkerdWasm(module, bindings, "./cubby_media_bg.js", {
  reclaimMemoryBytes: 16 * 1024 * 1024,
});

export const {
  isWasmInstantiated,
  getWasmMemoryBytes,
  getWasmPeakMemoryBytes,
} = media;

// oxlint-disable-next-line import/export -- Explicit exports override selected wasm-bindgen exports with managed calls.
export * from "./media/cubby_media_bg.js";
export const inspect_image_bytes = media.managed(bindings.inspect_image_bytes);
export const prepare_analysis_png = media.managed(
  bindings.prepare_analysis_png,
);
export const prepare_model_image = media.managed(bindings.prepare_model_image);
