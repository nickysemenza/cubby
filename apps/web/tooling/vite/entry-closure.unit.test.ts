import { describe, expect, it } from "vite-plus/test";
import { analyzeEntries } from "./entry-closure.ts";

function chunk(
  fileName: string,
  {
    isEntry = false,
    imports = [],
    dynamicImports = [],
    moduleIds = [],
  }: {
    isEntry?: boolean;
    imports?: string[];
    dynamicImports?: string[];
    moduleIds?: string[];
  } = {},
) {
  return {
    type: "chunk" as const,
    fileName,
    isEntry,
    imports,
    dynamicImports,
    moduleIds,
  };
}

describe("analyzeEntries", () => {
  it("reports each banned module once with its shortest static import chain", () => {
    const wasm = "/app/src/lib/wasm.ts";
    const route = "/app/src/routes/products.tsx?tsr-split=loader,component";
    const bundle = {
      "main.js": chunk("main.js", {
        isEntry: true,
        imports: ["bridge.js"],
        moduleIds: [route],
      }),
      "admin.js": chunk("admin.js", { isEntry: true, imports: ["shared.js"] }),
      "bridge.js": chunk("bridge.js", { imports: ["shared.js"] }),
      "shared.js": chunk("shared.js", {
        imports: ["bridge.js"],
        moduleIds: [wasm],
      }),
    };

    expect(analyzeEntries(bundle).common).toEqual(
      new Set(["bridge.js", "shared.js"]),
    );
    expect(analyzeEntries(bundle).violations).toEqual([
      `main.js: split route component (${route}) via main.js`,
      `shared.js: WASM runtime (~/lib/wasm*) (${wasm}) via admin.js -> shared.js`,
    ]);
  });

  it("allows banned modules behind dynamic imports and ignores assets and external imports", () => {
    const bundle = {
      "main.js": chunk("main.js", {
        isEntry: true,
        imports: ["shared.js", "site.css", "external-package"],
        dynamicImports: ["products.js"],
      }),
      "shared.js": chunk("shared.js", {
        moduleIds: ["/app/src/routes/products.tsx?tsr-split=loader"],
      }),
      "site.css": { type: "asset" as const },
      "products.js": chunk("products.js", {
        imports: ["metadata.js"],
        moduleIds: ["/app/src/routes/products.tsx?tsr-split=component"],
      }),
      "metadata.js": chunk("metadata.js", {
        moduleIds: ["/app/src/entity/generated/entity-list-fields.gen.ts"],
      }),
    };

    expect(analyzeEntries(bundle)).toEqual({
      violations: [],
      common: new Set(["main.js", "shared.js"]),
    });
  });
});
