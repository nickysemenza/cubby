import * as bindings from "./media/cubby_media_bg.js";
import module from "./media/cubby_media_bg.wasm";
import { createWorkerdWasm } from "./workerd-loader.js";

// A JPEG/WebP/PNG decode or resize can grow linear memory to 10–48 MiB. Past
// 2 MiB the instance is dropped after the managed call instead of pinning that
// buffer inside a 128 MiB Durable Object isolate. Small steady-state calls keep
// their instance; re-instantiating the precompiled module is cheap.
const media = createWorkerdWasm(module, bindings, "./cubby_media_bg.js", {
  reclaimMemoryBytes: 2 * 1024 * 1024,
});

export const {
  isWasmInstantiated,
  getWasmMemoryBytes,
  getWasmPeakMemoryBytes,
} = media;

// oxlint-disable-next-line import/export -- Explicit exports override selected wasm-bindgen exports with managed calls.
export * from "./media/cubby_media_bg.js";
export const inspect_image_bytes = media.managed(bindings.inspect_image_bytes);
export const perceptual_hash_image_bytes = media.managed(
  bindings.perceptual_hash_image_bytes,
);
export const prepare_analysis_png = media.managed(
  bindings.prepare_analysis_png,
);
export const prepare_model_image = media.managed(bindings.prepare_model_image);
export const sample_garment_swatch = media.managed(
  bindings.sample_garment_swatch,
);
