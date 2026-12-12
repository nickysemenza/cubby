/**
 * Builds the unpacked extension into `dist/` with no bundler and no installed
 * dependency (Node 24+ only).
 */
import { execFileSync } from "node:child_process";
import { cp, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { stripTypeScriptTypes } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const repo = join(root, "../..");
const src = join(root, "src");
const dist = join(root, "dist");
const toJs = async (file: string) =>
  stripTypeScriptTypes(await readFile(file, "utf8"), {
    mode: "strip",
  })
    .replaceAll("@cubby/schemas/retailer-registry", "./retailer-registry.js")
    .replaceAll(/(from\s+["']\.\/[^"']+)\.ts(["'])/gu, "$1.js$2");

function gitBuildLabel() {
  const git = (...args: string[]) =>
    execFileSync("git", ["-C", repo, ...args], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  try {
    const hash = git("rev-parse", "--short=8", "HEAD");
    const dirty = git("status", "--porcelain", "--untracked-files=normal");
    return hash + (dirty ? " · dirty" : "");
  } catch {
    return "source archive";
  }
}

const manifestPath = join(root, "manifest.json");
const { version } = JSON.parse(await readFile(manifestPath, "utf8")) as {
  version: string;
};
const buildLabel = `v${version} · ${gitBuildLabel()}`;

await rm(dist, { recursive: true, force: true });
await mkdir(dist, { recursive: true });
await writeFile(
  join(dist, "retailer-registry.js"),
  await toJs(join(repo, "packages/schemas/src/retailer-registry.ts")),
);
for (const name of await readdir(src)) {
  const from = join(src, name);
  if (name.endsWith(".d.ts")) continue;
  if (name.endsWith(".ts"))
    await writeFile(
      join(dist, name.replace(/\.ts$/u, ".js")),
      await toJs(from),
    );
  else if (name === "options.html")
    await writeFile(
      join(dist, name),
      (await readFile(from, "utf8")).replace("__CUBBY_BUILD__", buildLabel),
    );
  else await cp(from, join(dist, name));
}
await cp(manifestPath, join(dist, "manifest.json"));
await cp(
  join(repo, "packages/design-tokens/brand.css"),
  join(dist, "brand.css"),
);
await cp(
  join(repo, "packages/shared/src/captured-order.css"),
  join(dist, "captured-order.css"),
);
console.log(`Built ${dist}`);
