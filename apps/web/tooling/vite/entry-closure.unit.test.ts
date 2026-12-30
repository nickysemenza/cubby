import { describe, expect, it } from "vite-plus/test";
import { analyzeEntry } from "./entry-closure.ts";

function chunk(
  options: {
    isEntry?: boolean;
    imports?: string[];
    dynamicImports?: string[];
    moduleIds?: string[];
  } = {},
) {
  return {
    type: "chunk" as const,
    isEntry: false,
    imports: [],
    moduleIds: [],
    ...options,
  };
}

describe("analyzeEntry", () => {
  it("rejects ambiguous preload roots", () => {
    const entry = chunk({ isEntry: true });
    expect(() => analyzeEntry({ a: entry, b: entry })).toThrow("found 2");
  });

  it("reports each banned module once with its shortest static import chain", () => {
    const wasm = "/app/src/lib/wasm.ts";
    const route = "/app/src/routes/products.tsx?tsr-split=loader,component";
    const bundle = {
      "main.js": chunk({
        isEntry: true,
        imports: ["bridge.js", "shared.js"],
        moduleIds: [route],
      }),
      "bridge.js": chunk({ imports: ["shared.js"] }),
      "shared.js": chunk({
        imports: ["bridge.js"],
        moduleIds: [wasm],
      }),
    };

    const { imports, violations } = analyzeEntry(bundle);
    expect(imports).toEqual(new Set(["main.js", "bridge.js", "shared.js"]));
    expect(violations).toEqual([
      `main.js: split route component (${route}) via main.js`,
      `shared.js: WASM runtime (${wasm}) via main.js -> shared.js`,
    ]);
  });

  it("allows banned modules behind dynamic imports and ignores assets and external imports", () => {
    const bundle = {
      "main.js": chunk({
        isEntry: true,
        imports: ["shared.js", "site.css", "external-package"],
        dynamicImports: ["products.js"],
      }),
      "shared.js": chunk({
        moduleIds: ["/app/src/routes/products.tsx?tsr-split=loader"],
      }),
      "site.css": { type: "asset" as const },
      "products.js": chunk({
        imports: ["metadata.js"],
        moduleIds: ["/app/src/routes/products.tsx?tsr-split=component"],
      }),
      "metadata.js": chunk({
        moduleIds: ["/app/src/entity/generated/entity-list-fields.gen.ts"],
      }),
    };

    expect(analyzeEntry(bundle)).toEqual({
      violations: [],
      imports: new Set(["main.js", "shared.js"]),
    });
  });
});
