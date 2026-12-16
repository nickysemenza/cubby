/**
 * Build the unpacked extension with Node 24+: each source file has its types
 * stripped. Bundle the evidence protocol separately so Chrome can resolve
 * the shared runtime validators without loading unrelated app code.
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
import { existsSync } from "node:fs";
import { cp, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { stripTypeScriptTypes } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { build } from "esbuild";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const repo = join(root, "../..");
const src = join(root, "src");
const safariIconSource = join(repo, "apps/web/public/favicon.svg");

const cliArgs = process.argv.slice(2);
let target: "chrome" | "safari" = "chrome";
let outOverride: string | null = null;
for (let i = 0; i < cliArgs.length; i += 1) {
  const arg = cliArgs[i];
  if (arg === "--target") {
    const value = cliArgs[++i];
    if (value !== "chrome" && value !== "safari") {
      throw new Error(`--target must be chrome or safari (got ${value ?? ""})`);
    }
    target = value;
  } else if (arg === "--out") {
    const value = cliArgs[++i];
    if (!value) throw new Error("--out requires a directory path");
    outOverride = resolve(value);
  } else {
    throw new Error(`Unknown build argument: ${arg}`);
  }
}
const isSafari = target === "safari";
const dist = outOverride ?? join(root, isSafari ? "dist-safari" : "dist");
const captureWeb = join(repo, "packages/wasm/capture-web");
const CAPTURE_FILES = ["cubby_capture.js", "cubby_capture_bg.wasm"] as const;
const toJs = async (file: string) =>
  stripTypeScriptTypes(await readFile(file, "utf8"), {
    mode: "strip",
  })
    .replaceAll(
      'from "@cubby/schemas/browser-repair"',
      'from "./browser-evidence.js"',
    )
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
await build({
  entryPoints: [join(repo, "packages/schemas/src/browser-evidence.ts")],
  outfile: join(dist, "browser-evidence.js"),
  bundle: true,
  format: "esm",
  platform: "browser",
  minify: true,
});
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
  !isSafari &&
  (process.env["CUBBY_CAPTURE_UPDATER"] === "1" ||
    process.env["CUBBY_CAPTURE_RELEASE"] === "1");
const browserName = isSafari ? "Safari" : "Chrome";
await writeFile(
  join(dist, "capture-origins.js"),
  [
    `export const CAPTURE_ORIGINS = ${JSON.stringify(captureOrigins)};`,
    `export const ALLOW_LOCAL_ORIGINS = ${JSON.stringify(allowLocalOrigins)};`,
    `export const BROWSER_TARGET = ${JSON.stringify(target)};`,
    `export const BROWSER_NAME = ${JSON.stringify(browserName)};`,
    `export const UPDATER_ENABLED = ${JSON.stringify(updaterEnabled)};`,
  ].join("\n") + "\n",
);
await mkdir(join(dist, "wasm"));
for (const file of CAPTURE_FILES)
  await cp(join(captureWeb, file), join(dist, "wasm", file));
const manifestObj: Record<string, unknown> = {
  ...rawManifest,
  version,
};
if (allowLocalOrigins) {
  const existingHostPerms = Array.isArray(manifestObj["host_permissions"])
    ? (manifestObj["host_permissions"] as string[])
    : [];
  manifestObj["host_permissions"] = [
    ...new Set([
      ...existingHostPerms,
      "http://localhost/*",
      "http://127.0.0.1/*",
    ]),
  ];
}
if (isSafari) {
  // Keep `nativeMessaging` on Safari so `api.ts` can proxy `/api/capture/*`
  // through `SafariWebExtensionHandler` using Cubby.app's Keychain session.
  const CHROME_ONLY_PERMISSIONS = new Set(["sidePanel", "tabGroups"]);
  delete manifestObj["key"];
  delete manifestObj["minimum_chrome_version"];
  delete manifestObj["side_panel"];
  delete manifestObj["incognito"];
  if (Array.isArray(manifestObj["permissions"])) {
    manifestObj["permissions"] = manifestObj["permissions"].filter(
      (permission) =>
        typeof permission === "string" &&
        !CHROME_ONLY_PERMISSIONS.has(permission),
    );
  }
  if (
    manifestObj["options_ui"] &&
    typeof manifestObj["options_ui"] === "object"
  ) {
    const optionsUi = {
      ...(manifestObj["options_ui"] as Record<string, unknown>),
    };
    delete optionsUi["open_in_tab"];
    manifestObj["options_ui"] = optionsUi;
  }
  manifestObj["icons"] = {
    48: "icon.svg",
    96: "icon.svg",
    128: "icon.svg",
    256: "icon.svg",
    512: "icon.svg",
  };
  if (manifestObj["action"] && typeof manifestObj["action"] === "object") {
    manifestObj["action"] = {
      ...(manifestObj["action"] as Record<string, unknown>),
      default_icon: {
        16: "icon.svg",
        32: "icon.svg",
      },
    };
  }
  manifestObj["browser_specific_settings"] = {
    safari: {
      strict_min_version: "26.0",
    },
  };
  await cp(safariIconSource, join(dist, "icon.svg"));
}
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
await cp(
  join(repo, "packages/design-tokens/brand.css"),
  join(dist, "brand.css"),
);
await cp(
  join(repo, "packages/design-tokens/orchard.css"),
  join(dist, "orchard.css"),
);
console.log(`Built ${dist}`);
