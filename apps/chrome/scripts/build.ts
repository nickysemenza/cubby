/**
 * Builds the unpacked extension into `dist/` with no bundler and no installed
 * dependency (Node 24+ only).
 */
import { cp, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { stripTypeScriptTypes } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const src = join(root, "src");
const dist = join(root, "dist");
const toJs = async (file: string) =>
  stripTypeScriptTypes(await readFile(file, "utf8"), {
    mode: "strip",
  }).replaceAll(/(from\s+["']\.\/[^"']+)\.ts(["'])/gu, "$1.js$2");

await rm(dist, { recursive: true, force: true });
await mkdir(dist, { recursive: true });
for (const name of await readdir(src)) {
  const from = join(src, name);
  if (name.endsWith(".d.ts")) continue;
  if (name.endsWith(".ts"))
    await writeFile(
      join(dist, name.replace(/\.ts$/u, ".js")),
      await toJs(from),
    );
  else await cp(from, join(dist, name));
}
await cp(join(root, "manifest.json"), join(dist, "manifest.json"));
console.log(`Built ${dist}`);
