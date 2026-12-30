// Shared Cloudflare Worker (`workerd`) loader for wasm-pack `--target bundler`
// outputs. `workerd` provides a pre-compiled `WebAssembly.Module` for `.wasm`
// imports (and forbids runtime byte instantiation), so we lazily instantiate on
// first call and expose memory/instantiation inspection for Worker telemetry.
//
// Linear memory only grows. With `reclaimMemoryBytes`, a `managed` export that
// leaves memory above that size, or traps, drops its instance once it returns:
// the next call instantiates afresh from the compiled module, and the dropped
// buffer is garbage instead of staying pinned for the isolate's lifetime.
export function createWorkerdWasm(
  module,
  bindings,
  importNamespace,
  { reclaimMemoryBytes } = {},
) {
  let instance;
  let startupFailure;
  // The isolate's high-water linear memory, kept across reclamation so
  // telemetry still observes a spike whose instance is already gone.
  let peakBytes = 0;
  let depth = 0;
  const liveBytes = () => instance?.exports?.memory?.buffer?.byteLength ?? 0;
  const exportsOnDemand = () => {
    if (startupFailure) throw startupFailure.error;
    if (instance) return instance.exports;
    try {
      const next = new WebAssembly.Instance(module, {
        [importNamespace]: bindings,
      });
      // Start imports may access memory/externrefs. Install the real exports
      // before starting so they cannot recursively instantiate the module.
      bindings.__wbg_set_wasm(next.exports);
      if (typeof next.exports.__wbindgen_start !== "function") {
        throw new Error(`${importNamespace} WASM is missing its start export`);
      }
      next.exports.__wbindgen_start();
      instance = next;
      return next.exports;
    } catch (error) {
      // A failed start can have modified wasm-bindgen's cached views. Keep
      // the startup error for this loader so no call can use those views
      // with a different instance.
      startupFailure = { error };
      bindings.__wbg_set_wasm(onDemand);
      throw error;
    }
  };

  // wasm-bindgen's functions access exports only when called. Importing the
  // capability surface never initializes WASM on unrelated Worker paths.
  const onDemand = new Proxy(
    {},
    {
      get: (_target, key) => exportsOnDemand()[key],
    },
  );
  bindings.__wbg_set_wasm(onDemand);

  const reclaim = () => {
    const { memory } = instance.exports;
    instance = undefined;
    bindings.__wbg_set_wasm(onDemand);
    // wasm-bindgen caches views of the buffer and rebuilds them only once it is
    // detached. Growing by zero pages detaches it, so the next call's views
    // address the new instance's memory rather than this dropped one.
    memory.grow(0);
  };

  // Settle after the outermost call: the glue reads results out of linear
  // memory after the raw export returns, so reclaiming any earlier is unsafe.
  const managed = (fn) =>
    reclaimMemoryBytes === undefined
      ? fn
      : function managedWasmCall(...args) {
          let trapped = false;
          depth += 1;
          try {
            return fn.apply(this, args);
          } catch (error) {
            trapped = error instanceof WebAssembly.RuntimeError;
            throw error;
          } finally {
            depth -= 1;
            if (depth === 0 && instance) {
              const bytes = liveBytes();
              if (bytes > peakBytes) peakBytes = bytes;
              if (trapped || bytes > reclaimMemoryBytes) reclaim();
            }
          }
        };

  return {
    isWasmInstantiated: () => instance !== undefined,
    getWasmMemoryBytes: liveBytes,
    getWasmPeakMemoryBytes: () => Math.max(peakBytes, liveBytes()),
    managed,
  };
}
