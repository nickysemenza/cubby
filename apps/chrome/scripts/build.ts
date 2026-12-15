/**
 * Build the unpacked extension with Node 24+: each source file has its types
 * stripped. The extension imports only types from `@cubby/schemas`, which the
 * strip removes, so no shared runtime module is copied into the build.
 *
 * The worker's post-DOM logic is the `cubby-capture` Rust crate built for the
 * web (`packages/wasm/capture-web`, made by `node scripts/ensure.ts wasm
 * --build`); its bindings and `.wasm` are copied into `dist/wasm/`.
 *
 * `CUBBY_CAPTURE_ORIGINS` (comma-separated `https://` origins) names the Cubby
 * deployments a connection code may point at. Unset, only a local development
 * server is accepted.
 */
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { cp, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { stripTypeScriptTypes } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const repo = join(root, "../..");
const src = join(root, "src");
const dist = join(root, "dist");
const captureWeb = join(repo, "packages/wasm/capture-web");
const CAPTURE_FILES = ["cubby_capture.js", "cubby_capture_bg.wasm"] as const;
const toJs = async (file: string) =>
  stripTypeScriptTypes(await readFile(file, "utf8"), {
    mode: "strip",
  })
    .replaceAll(/(from\s+["']\.\/[^"']+)\.ts(["'])/gu, "$1.js$2")
    .replaceAll(/(from\s+["']\.\/sha256)(["'])/gu, "$1.js$2")
    .replaceAll(
      /from\s+["']@cubby\/shared\/browser-domains["']/gu,
      'from "./browser-domains.js"',
    )
    .replaceAll(
      /from\s+["']@cubby\/shared\/browser-capture["']/gu,
      'from "./browser-capture.js"',
    )
    .replaceAll(
      /from\s+["'](?:\.\.\/)+packages\/wasm\/capture-web\/cubby_capture\.js["']/gu,
      'from "./wasm/cubby_capture.js"',
    );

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
const rawManifest = JSON.parse(await readFile(manifestPath, "utf8")) as Record<
  string,
  unknown
>;
const versionOverride = process.env["CUBBY_CAPTURE_VERSION"]?.trim();
if (versionOverride && !/^\d{1,5}(?:\.\d{1,5}){0,3}$/u.test(versionOverride)) {
  throw new Error(
    `CUBBY_CAPTURE_VERSION: ${versionOverride} is not a valid Chrome extension version`,
  );
}
if (versionOverride) {
  const parts = versionOverride.split(".").map(Number);
  if (parts.some((n) => !Number.isInteger(n) || n < 0 || n > 65_535)) {
    throw new Error(
      `CUBBY_CAPTURE_VERSION: ${versionOverride} has a segment outside 0..65535`,
    );
  }
}
const version = versionOverride || String(rawManifest["version"] ?? "2.72.0");
const buildId =
  process.env["CUBBY_CAPTURE_BUILD_ID"]?.trim() ||
  `${version}-${randomBytes(4).toString("hex")}`;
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

const missing = CAPTURE_FILES.filter(
  (file) => !existsSync(join(captureWeb, file)),
);
if (missing.length)
  throw new Error(
    `packages/wasm/capture-web is missing ${missing.join(", ")}: run \`node scripts/ensure.ts wasm --build\` from the repository root first.`,
  );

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
  else if (name === "options.html" || name === "sidepanel.html")
    await writeFile(
      join(dist, name),
      (await readFile(from, "utf8")).replace("__CUBBY_BUILD__", buildLabel),
    );
  else await cp(from, join(dist, name));
}
await writeFile(
  join(dist, "browser-domains.js"),
  await toJs(join(repo, "packages/shared/src/browser-domains.ts")),
);
await writeFile(
  join(dist, "browser-capture.js"),
  await toJs(join(repo, "packages/shared/src/browser-capture.ts")),
);
await writeFile(
  join(dist, "sha256.js"),
  await toJs(join(repo, "packages/shared/src/sha256.ts")),
);
const allowLocalOrigins = process.env["CUBBY_CAPTURE_RELEASE"] !== "1";
const updaterEnabled =
  process.env["CUBBY_CAPTURE_UPDATER"] === "1" ||
  process.env["CUBBY_CAPTURE_RELEASE"] === "1";
await writeFile(
  join(dist, "capture-origins.js"),
  [
    `export const CAPTURE_ORIGINS = ${JSON.stringify(captureOrigins)};`,
    `export const ALLOW_LOCAL_ORIGINS = ${JSON.stringify(allowLocalOrigins)};`,
    `export const UPDATER_ENABLED = ${JSON.stringify(updaterEnabled)};`,
    `export const BUILD_ID = ${JSON.stringify(buildId)};`,
  ].join("\n") + "\n",
);
await mkdir(join(dist, "wasm"));
for (const file of CAPTURE_FILES)
  await cp(join(captureWeb, file), join(dist, "wasm", file));
const manifestObj: Record<string, unknown> = {
  ...rawManifest,
  version,
};
const cubbyMatches = [
  ...captureOrigins.map((origin) => `${origin}/*`),
  ...(allowLocalOrigins ? ["http://localhost/*", "http://127.0.0.1/*"] : []),
];
if (cubbyMatches.length) {
  manifestObj["content_scripts"] = [
    {
      matches: cubbyMatches,
      js: ["cubby-bridge.js"],
      run_at: "document_start",
    },
  ];
}
await writeFile(
  join(dist, "manifest.json"),
  JSON.stringify(manifestObj, null, 2) + "\n",
);
await writeFile(
  join(dist, "build-info.json"),
  JSON.stringify(
    {
      version,
      buildId,
      builtAt: new Date().toISOString(),
    },
    null,
    2,
  ) + "\n",
);
await cp(
  join(repo, "packages/design-tokens/brand.css"),
  join(dist, "brand.css"),
);
await cp(
  join(repo, "packages/design-tokens/orchard.css"),
  join(dist, "orchard.css"),
);
console.log(`Built ${dist}`);
