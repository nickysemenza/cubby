// Shared Cloudflare Worker (`workerd`) loader for wasm-pack `--target bundler`
// outputs. `workerd` provides a pre-compiled `WebAssembly.Module` for `.wasm`
// imports (and forbids runtime byte instantiation), so we lazily instantiate on
// first call and expose memory/instantiation inspection for Worker telemetry.
export function createWorkerdWasm(module, bindings, importNamespace) {
  let instance;
  const exportsOnDemand = () => {
    if (instance) return instance.exports;
    instance = new WebAssembly.Instance(module, {
      [importNamespace]: bindings,
    });
    // Start imports may access memory/externrefs. Install the real exports
    // before starting so they cannot recursively instantiate the module.
    bindings.__wbg_set_wasm(instance.exports);
    if (typeof instance.exports.__wbindgen_start !== "function") {
      throw new Error(`${importNamespace} WASM is missing its start export`);
    }
    instance.exports.__wbindgen_start();
    return instance.exports;
  };

  // wasm-bindgen's functions access exports only when called. Importing the
  // capability surface never initializes WASM on unrelated Worker paths.
  bindings.__wbg_set_wasm(
    new Proxy(
      {},
      {
        get: (_target, key) => exportsOnDemand()[key],
      },
    ),
  );

  return {
    isWasmInstantiated: () => instance !== undefined,
    getWasmMemoryBytes: () =>
      instance?.exports?.memory?.buffer?.byteLength ?? 0,
  };
}
