import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vite-plus/test";

import { esmGlobs } from "./module-globs";

it("collapses nested JS files under .js directories only for an exact manifest", ({
  onTestFinished,
}) => {
  const root = mkdtempSync(join(tmpdir(), "worker-bundle-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "vendor", "fixture.js"), { recursive: true });
  const files = ["index.js", "vendor/fixture.js/chunk.js", "module.mjs"];
  for (const file of files) writeFileSync(join(root, file), "");
  expect(esmGlobs(root, files)).toEqual(["module.mjs", "**/*.js"]);

  writeFileSync(join(root, "extra.js"), "");
  expect(esmGlobs(root, files)).toEqual(files);
  rmSync(join(root, "index.js"));
  expect(esmGlobs(root, files)).toEqual(files);
  rmSync(join(root, "extra.js"));
  expect(esmGlobs(root, files)).toEqual(files);
});
