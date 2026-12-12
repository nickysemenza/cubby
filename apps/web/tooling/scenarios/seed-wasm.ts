import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";

export function registerSeedWasm() {
  // Vite+ can send the generated recipebridge binaries through its CommonJS
  // script loader. Keep native WebAssembly imports for the Node seed process.
  const wasmRoot = new URL("../../../../packages/wasm/", import.meta.url).href;
  return registerHooks({
    load(url, context, nextLoad) {
      if (url.startsWith(wasmRoot) && url.endsWith(".wasm"))
        return {
          format: "wasm",
          shortCircuit: true,
          source: readFileSync(new URL(url)),
        };
      return nextLoad(url, context);
    },
  });
}
