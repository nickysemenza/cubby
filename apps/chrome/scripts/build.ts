/**
 * Build the unpacked extension with esbuild. Keep extension modules separate
 * so they share one instance per page or worker, and bundle the evidence
 * protocol separately from the broader browser repair contract.
 *
 * The worker's post-DOM logic is the `cubby-capture` Rust crate built for the
 * web (`packages/wasm/capture-web`, made by `node tools/ensure.ts capture-web
 * --build`); esbuild bundles its bindings. Only the binary is copied.
 *
 * `CUBBY_CAPTURE_ORIGINS` (comma-separated `https://` origins) names the Cubby
 * deployments a connection code may point at. Unset, only a local development
 * server is accepted.
 */
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { cp, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { commitUrl } from "@cubby/schemas/values/repository";
import { build } from "esbuild";

import { parseCaptureOrigins } from "./capture-origins.ts";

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

function gitBuildLabel() {
  const git = (...args: string[]) =>
    execFileSync("git", ["-C", repo, ...args], {
      encoding: "utf8",
      env: { ...process.env, TZ: "America/Los_Angeles" },
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  try {
    const hash = git("rev-parse", "HEAD");
    const date = git(
      "show",
      "-s",
      "--format=%cd",
      "--date=format-local:%b %-d, %Y, %-I:%M %p",
    );
    const dirty = git("status", "--porcelain", "--untracked-files=normal");
    return `<a href="${commitUrl(hash)}" target="_blank" rel="noreferrer">${hash.slice(0, 8)}</a>${dirty ? " · dirty" : ""} · ${date}`;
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
const version = versionOverride || rawManifest["version"];
if (typeof version !== "string" || !version.trim())
  throw new Error("manifest.json is missing its extension version");
// Xcode fills in the app's build number, the one TestFlight lists.
const appBuild = isSafari ? " · app build __CUBBY_APP_BUILD__" : "";
const buildLabel = `v${version} · ${gitBuildLabel()}${appBuild}`;

const captureOrigins = parseCaptureOrigins(
  process.env["CUBBY_CAPTURE_ORIGINS"] ?? "",
).map((url) => url.origin);

// Tasks (CUBBY_TASK, root vite.config.ts) and release jobs prepare capture
// before bundling. Direct builds also need to pick up local Rust edits, even
// when a previous binary exists.
if (
  process.env.CUBBY_TASK === undefined &&
  (!process.env.CI ||
    CAPTURE_FILES.some((file) => !existsSync(join(captureWeb, file))))
) {
  execFileSync(
    process.execPath,
    [join(repo, "tools/ensure.ts"), "capture-web"],
    {
      cwd: repo,
      stdio: "inherit",
    },
  );
}

// Chrome serializes the page reader without its imports, so the price rule it
// judges the page with is written into its body.
const READER_ANCHOR = "// PAGE_PRICE is declared here by the build.";
const [priceRule] = (
  await build({
    entryPoints: [join(repo, "packages/schemas/src/values/page-price.ts")],
    bundle: true,
    format: "iife",
    globalName: "rule",
    platform: "browser",
    target: "esnext",
    write: false,
  })
).outputFiles;

await rm(dist, { recursive: true, force: true });
await mkdir(dist, { recursive: true });
const sourceFiles = await readdir(src);
const moduleEntries = sourceFiles.filter(
  (name) =>
    name.endsWith(".ts") &&
    !name.endsWith(".d.ts") &&
    name !== "cubby-bridge.ts",
);
const sharedEntries = {
  "browser-domains": "@cubby/schemas/values/browser-domains",
  "browser-capture": "@cubby/schemas/values/browser-capture",
};
const runtimeImports = new Map([
  ...moduleEntries.map(
    (name) => [join(src, name), `./${name.slice(0, -3)}.js`] as const,
  ),
  ...Object.entries(sharedEntries).map(
    ([name, specifier]) => [specifier, `./${name}.js`] as const,
  ),
  ["@cubby/schemas/browser-evidence", "./browser-evidence.js"],
]);
await build({
  absWorkingDir: root,
  entryPoints: {
    ...Object.fromEntries(
      moduleEntries
        .filter((name) => name !== "capture-origins.ts")
        .map((name) => [name.slice(0, -3), join(src, name)]),
    ),
    ...sharedEntries,
  },
  outdir: dist,
  bundle: true,
  format: "esm",
  platform: "browser",
  // Serialized scripting.executeScript callbacks must stay self-contained.
  target: "esnext",
  plugins: [
    {
      name: "extension-runtime-imports",
      setup({ onLoad, onResolve }) {
        onLoad({ filter: /[/\\]compact-bundle\.ts$/ }, async ({ path }) => {
          const source = await readFile(path, "utf8");
          if (!source.includes(READER_ANCHOR))
            throw new Error("compact-bundle.ts lost its PAGE_PRICE anchor");
          return {
            loader: "ts",
            contents: source.replace(
              READER_ANCHOR,
              () =>
                `const PAGE_PRICE = (() => { ${priceRule!.text}\nreturn rule.pagePrice; })();`,
            ),
          };
        });
        onResolve({ filter: /.*/ }, ({ kind, path, resolveDir }) => {
          if (kind === "entry-point") return;
          const specifier = path.startsWith(".")
            ? resolve(resolveDir, path)
            : path;
          if (specifier === "@cubby/schemas/browser-repair") {
            return {
              errors: [
                {
                  text: "Extension runtime code must not import @cubby/schemas/browser-repair; import runtime evidence symbols from @cubby/schemas/browser-evidence and keep repair-only imports type-only.",
                },
              ],
            };
          }
          const emitted = runtimeImports.get(specifier);
          if (emitted) return { path: emitted, external: true };
        });
      },
    },
  ],
});
// Chrome injects this file as a classic script, including into open Cubby tabs.
await build({
  entryPoints: [join(src, "cubby-bridge.ts")],
  outfile: join(dist, "cubby-bridge.js"),
  bundle: true,
  format: "iife",
  platform: "browser",
  define: {
    __CUBBY_EXTENSION_VERSION__: JSON.stringify(version),
  },
});
await build({
  entryPoints: [join(repo, "packages/schemas/src/browser-evidence.ts")],
  outfile: join(dist, "browser-evidence.js"),
  bundle: true,
  format: "esm",
  platform: "browser",
  minify: true,
});
for (const name of sourceFiles) {
  const from = join(src, name);
  if (name.endsWith(".ts")) continue;
  if (name === "options.html")
    await writeFile(
      join(dist, name),
      (await readFile(from, "utf8")).replace("__CUBBY_BUILD__", buildLabel),
    );
  else await cp(from, join(dist, name));
}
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
    `export const EXTENSION_VERSION = ${JSON.stringify(version)};`,
  ].join("\n") + "\n",
);
await mkdir(join(dist, "wasm"));
await cp(
  join(captureWeb, "cubby_capture_bg.wasm"),
  join(dist, "wasm/cubby_capture_bg.wasm"),
);
const manifestObj: Record<string, unknown> = {
  ...rawManifest,
  version,
};
const localHostPatterns = allowLocalOrigins
  ? ["http://localhost/*", "http://127.0.0.1/*"]
  : [];
if (allowLocalOrigins) {
  const existingHostPerms = Array.isArray(manifestObj["host_permissions"])
    ? (manifestObj["host_permissions"] as string[])
    : [];
  manifestObj["host_permissions"] = [
    ...new Set([...existingHostPerms, ...localHostPatterns]),
  ];
}
if (isSafari) {
  // Keep nativeMessaging for app-authenticated capture requests.
  for (const key of [
    "key",
    "minimum_chrome_version",
    "optional_permissions",
    "side_panel",
    "incognito",
  ])
    delete manifestObj[key];
  const permissions = manifestObj["permissions"];
  if (Array.isArray(permissions))
    manifestObj["permissions"] = permissions.filter(
      (p) => p !== "sidePanel" && p !== "tabGroups",
    );
  const options = manifestObj["options_ui"];
  if (options && typeof options === "object" && "open_in_tab" in options)
    delete options.open_in_tab;
  const icons = (...sizes: number[]) =>
    Object.fromEntries(sizes.map((size) => [size, "icon.svg"]));
  manifestObj["icons"] = icons(48, 96, 128, 256, 512);
  const action = manifestObj["action"];
  if (action && typeof action === "object")
    manifestObj["action"] = { ...action, default_icon: icons(16, 32) };
  manifestObj["browser_specific_settings"] = {
    safari: { strict_min_version: "26.0" },
  };
  await cp(safariIconSource, join(dist, "icon.svg"));
}
const cubbyMatches = [
  ...captureOrigins.map((origin) => `${origin}/*`),
  ...localHostPatterns,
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
if (isSafari) {
  for (const file of [
    "manifest.json",
    "background.js",
    "icon.svg",
    "wasm/cubby_capture_bg.wasm",
  ]) {
    const fullPath = join(dist, file);
    if (!existsSync(fullPath)) {
      throw new Error(`Missing Safari extension bundle file: ${fullPath}`);
    }
  }
}
console.log(`Built ${dist}`);
