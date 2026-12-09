// Cloudflare Worker adapter for `@cubby/recipebridge/media`.
// Instantiates lazily on first media call and drops the instance whenever a
// heavy decode/encode grows linear memory past 4 MiB or traps, preventing
// 32-48 MiB image buffers from staying pinned in a 128 MiB Worker isolate.
import module from "./media/cubby_media_bg.wasm";
import {
  __cubby_reset_instance,
  initSync,
  inspect_image_bytes as rawInspectImageBytes,
  prepare_analysis_png as rawPrepareAnalysisPng,
  prepare_model_image as rawPrepareModelImage,
} from "./media/cubby_media.js";

const RECLAIM_MEMORY_BYTES = 4 * 1024 * 1024;

let activeExports;

function ensureInstance() {
  if (!activeExports) {
    activeExports = initSync({ module });
  }
  return activeExports;
}

function dropInstance() {
  activeExports = undefined;
  __cubby_reset_instance();
}

function withManagedMemory(fn) {
  const exports = ensureInstance();
  let trapped = false;
  try {
    return fn();
  } catch (error) {
    trapped = error instanceof WebAssembly.RuntimeError;
    throw error;
  } finally {
    const bytes = exports?.memory?.buffer?.byteLength ?? 0;
    if (trapped || bytes > RECLAIM_MEMORY_BYTES) {
      dropInstance();
    }
  }
}

export function isMediaWasmInstantiated() {
  return activeExports !== undefined;
}

export function inspect_image_bytes(bytes, options) {
  return withManagedMemory(() => rawInspectImageBytes(bytes, options));
}

export function prepare_model_image(bytes, detail) {
  return withManagedMemory(() => rawPrepareModelImage(bytes, detail));
}

export function prepare_analysis_png(bytes, maxEdge, maxBytes) {
  return withManagedMemory(() =>
    rawPrepareAnalysisPng(bytes, maxEdge, maxBytes),
  );
}
