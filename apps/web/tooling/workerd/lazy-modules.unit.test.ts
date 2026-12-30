import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { loadModulesOnFirstUse } from "./lazy-modules.ts";

const RUNTIME = `var __esmMin=(e,t)=>()=>(e&&(t=e(e=0)),t);export{__esmMin as n};`;
const module = (name: string, body: string, imports = "") =>
  `import{n as e}from"./rolldown-runtime.js";${imports}` +
  `function init_${name}(){return(init_${name}=e(()=>{${body}}))()}`;

let directory: string | undefined;
afterEach(() => {
  if (directory) rmSync(directory, { recursive: true, force: true });
  directory = undefined;
});

/** Writes chunks shaped like Rolldown's Worker output and runs the pass. */
function build(chunks: Record<string, string>) {
  directory = mkdtempSync(path.join(tmpdir(), "lazy-modules-"));
  const files = {
    "package.json": `{"type":"module"}`,
    "index.js": `export{};`,
    "assets/rolldown-runtime.js": RUNTIME,
    ...chunks,
  };
  for (const [file, code] of Object.entries(files)) {
    const target = path.join(directory, file);
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, code);
  }
  loadModulesOnFirstUse(directory);
  // Node loads them itself; the test runner would transform an `import()`.
  const load = createRequire(path.join(directory, "index.js"));
  return (file: string) => load(`./${file}`);
}

const log = `(globalThis.__loaded??=[])`;
const loaded = () => {
  const { __loaded } = globalThis as { __loaded?: string[] };
  return __loaded?.splice(0) ?? [];
};
const leaf = (name: string) =>
  `${module(name, `${log}.push("${name}"),v="${name}"`)}var v;export{v as t,init_${name} as n};`;

describe("loadModulesOnFirstUse", () => {
  it("evaluates an imported module when a request first reads its binding", () => {
    const load = build({
      "assets/product.js": leaf("product"),
      "assets/vendor-record.js": leaf("vendor_record"),
      "assets/map.js":
        module(
          "map",
          `init_product(),init_vendor_record(),fields={product:p,vendor:v},spread={...{b:1,product:0},product:p}`,
          `import{t as p,n as init_product}from"./product.js";import{t as v,n as init_vendor_record}from"./vendor-record.js";`,
        ) +
        `var fields,spread;function field(k){return fields[k]}function spreadKeys(){return Object.keys(spread)}export{field,spreadKeys,init_map};`,
    });
    const map = load("assets/map.js");
    map.init_map();
    expect(loaded()).toEqual([]);
    expect(map.field("vendor")).toBe("vendor_record");
    expect(loaded()).toEqual(["vendor_record"]);
    expect(map.field("vendor")).toBe("vendor_record");
    expect(loaded()).toEqual([]);
    // A getter beside a spread would move the key.
    expect(map.spreadKeys()).toEqual(["b", "product"]);
    expect(loaded()).toEqual(["product"]);
  });

  it("keeps a bare import, which only its side effect justifies", () => {
    const load = build({
      "assets/setup.js": `${log}.push("setup");`,
      "assets/user.js": `import"./setup.js";${module("user", "")}export{init_user};`,
    });
    load("assets/user.js");
    expect(loaded()).toEqual(["setup"]);
  });

  it("fails the build when a module registers itself with an unknown owner", () => {
    expect(() =>
      build({
        "assets/registry.js": `${module("registry", "")}function registerThing(){}export{registerThing,init_registry};`,
        "assets/thing.js":
          module(
            "thing",
            `init_registry(),registerThing(1)`,
            `import{registerThing,init_registry}from"./registry.js";`,
          ) + `export{init_thing};`,
      }),
    ).toThrow("add it to REGISTRATIONS");
  });
});
