// Node / Vitest adapter for `@cubby/recipebridge/media`.
// Shares the same lazy-init and memory-reclaim/trap-recovery contract as
// `media-workerd.js`, loading the `.wasm` bytes from disk once.
import { readFileSync } from "node:fs";

import {
  __cubby_reset_instance,
  initSync,
  inspect_image_bytes as rawInspectImageBytes,
  prepare_analysis_png as rawPrepareAnalysisPng,
  prepare_model_image as rawPrepareModelImage,
} from "./media/cubby_media.js";

const RECLAIM_MEMORY_BYTES = 4 * 1024 * 1024;

let compiledModule;
let activeExports;

function getModule() {
  if (!compiledModule) {
    const bytes = readFileSync(
      new URL("./media/cubby_media_bg.wasm", import.meta.url),
    );
    compiledModule = new WebAssembly.Module(bytes);
  }
  return compiledModule;
}

function ensureInstance() {
  if (!activeExports) {
    activeExports = initSync({ module: getModule() });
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
