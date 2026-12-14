/**
 * The service worker's `cubby-capture` WASM: the post-DOM half of capture
 * (inspection, order-number ranking, receipt fingerprint, JSON-LD/OpenGraph
 * scrubbing, redaction), the same Rust the Cubby server runs.
 *
 * MV3 service workers allow neither top-level `await` nor dynamic
 * `import()`, so the bindings are imported statically and the module is
 * instantiated lazily, once, from the extension's own
 * `wasm/cubby_capture_bg.wasm` (copied in by `scripts/build.ts`; the
 * manifest's `'wasm-unsafe-eval'` lets it compile). A failed load is retried
 * on the next call.
 */
import initCapture, * as capture from "../../../packages/wasm/capture-web/cubby_capture.js";

export type CaptureWasm = typeof capture;

let ready: Promise<CaptureWasm> | null = null;

/** The instantiated module, loading it on first use. */
export function captureWasm(): Promise<CaptureWasm> {
  ready ??= initCapture({
    module_or_path: chrome.runtime.getURL("wasm/cubby_capture_bg.wasm"),
  }).then(
    () => capture,
    (error: unknown) => {
      ready = null;
      throw error;
    },
  );
  return ready;
}
