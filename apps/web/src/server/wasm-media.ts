import * as mediaModule from "@cubby/recipebridge/media";

import { instrumentWasm, type ImmutableWasm } from "~/lib/wasm-runtime";

const mediaInstance = {
  inspect_image_bytes: mediaModule.inspect_image_bytes,
  prepare_analysis_png: mediaModule.prepare_analysis_png,
  prepare_model_image: mediaModule.prepare_model_image,
};

/** Worker-only image codec WASM (`cubby-media`), with memory reclamation on heavy decodes. */
export const mediaWasm: ImmutableWasm<typeof mediaInstance> =
  instrumentWasm(mediaInstance);

const checkMediaWasmInstantiated: unknown = Reflect.get(
  mediaModule,
  "isMediaWasmInstantiated",
);

/** Whether `cubby-media` currently holds a live `WebAssembly.Instance`. */
export function isMediaWasmInstantiated(): boolean {
  if (typeof checkMediaWasmInstantiated === "function") {
    return Boolean(Reflect.apply(checkMediaWasmInstantiated, undefined, []));
  }
  return false;
}
