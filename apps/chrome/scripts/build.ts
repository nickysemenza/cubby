/**
 * Build the unpacked extension with Node 24+: each source file has its types
 * stripped, and the two shared modules it imports from `@cubby/schemas` are
 * copied beside it.
 *
 * `CUBBY_CAPTURE_ORIGINS` (comma-separated `https://` origins) names the Cubby
 * deployments a connection code may point at. Unset, only a local development
 * server is accepted.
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
    .replaceAll("@cubby/schemas/receipt-validator", "./receipt-validator.js")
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

const captureOrigins = (process.env["CUBBY_CAPTURE_ORIGINS"] ?? "")
  .split(",")
  .map((origin) => origin.trim())
  .filter(Boolean);
for (const origin of captureOrigins)
  if (!URL.canParse(origin) || new URL(origin).origin !== origin)
    throw new Error(`CUBBY_CAPTURE_ORIGINS: ${origin} is not an origin`);
  else if (new URL(origin).protocol !== "https:")
    throw new Error(`CUBBY_CAPTURE_ORIGINS: ${origin} is not https`);

await rm(dist, { recursive: true, force: true });
await mkdir(dist, { recursive: true });
for (const shared of ["retailer-registry", "receipt-validator"])
  await writeFile(
    join(dist, shared + ".js"),
    await toJs(join(repo, "packages/schemas/src", shared + ".ts")),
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
await writeFile(
  join(dist, "capture-origins.js"),
  `export const CAPTURE_ORIGINS = ${JSON.stringify(captureOrigins)};\n`,
);
await cp(manifestPath, join(dist, "manifest.json"));
await cp(
  join(repo, "packages/design-tokens/brand.css"),
  join(dist, "brand.css"),
);
console.log(`Built ${dist}`);
