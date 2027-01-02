import * as mediaModule from "@cubby/recipebridge/media";

import { instrumentWasm, type ImmutableWasm } from "~/lib/wasm-runtime";
import { registerWasmModuleTelemetry } from "~/server/wasm-telemetry";

/** Current linear memory bytes allocated by `cubby-media` (0 before first call). */
export const getMediaWasmMemoryBytes = registerWasmModuleTelemetry(
  "media",
  mediaModule,
);

const mediaInstance = {
  inspect_image_bytes: mediaModule.inspect_image_bytes,
  perceptual_hash_image_bytes: mediaModule.perceptual_hash_image_bytes,
  prepare_analysis_png: mediaModule.prepare_analysis_png,
  prepare_model_image: mediaModule.prepare_model_image,
  sample_garment_swatch: mediaModule.sample_garment_swatch,
};

/** Worker-only image codec WASM (`cubby-media`), lazily instantiated on first call. */
export const mediaWasm: ImmutableWasm<typeof mediaInstance> =
  instrumentWasm(mediaInstance);
