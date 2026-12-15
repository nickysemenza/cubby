/**
 * Zip the unpacked build.
 *
 *   pnpm --dir apps/chrome package
 *     A private local archive for "Load unpacked" in your own profile.
 *
 *   CUBBY_CAPTURE_ORIGINS=https://cubby.example \
 *     pnpm --dir apps/chrome package -- --release
 *     A Chrome Web Store upload (Private / Trusted Testers). Refuses an
 *     empty, non-https or local origin list, checks the built files, and
 *     prints the zip path, SHA-256, version and origins for the release log.
 *     See docs/guide/chrome-web-store-release.md.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, rm } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const dist = join(root, "dist");
const args = process.argv.slice(2).filter((arg) => arg !== "--");
const allowedArgs = new Set(["--release", "--json"]);
const unknown = args.filter((arg) => !allowedArgs.has(arg));
if (unknown.length > 0) fail(`unknown argument ${unknown.join(" ")}`);
const release = args.includes("--release");
const jsonOut = args.includes("--json");

function fail(message: string): never {
  console.error(`package: ${message}`);
  process.exit(1);
}

/** Loopback and private-name hosts a store build must never point at. */
function isLocalHost(hostname: string) {
  const host = hostname
    .replace(/^\[|\]$/gu, "")
    .replace(/\.+$/u, "")
    .toLowerCase();
  return (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host === "0.0.0.0" ||
    host === "::1" ||
    host === "::" ||
    host === "0:0:0:0:0:0:0:1" ||
    host === "0:0:0:0:0:0:0:0" ||
    /^127\.\d+\.\d+\.\d+$/u.test(host) ||
    /^::ffff:(?:127\.|0\.0\.0\.0$|7f[0-9a-f]{2}:|0:0$)/u.test(host)
  );
}

function releaseOrigins() {
  const origins = (process.env["CUBBY_CAPTURE_ORIGINS"] ?? "")
    .split(",")
    .map((origin) => origin.trim())
    .filter(Boolean);
  if (origins.length === 0)
    fail(
      "--release needs CUBBY_CAPTURE_ORIGINS (comma-separated https:// origins of your Cubby deployments)",
    );
  for (const origin of origins) {
    if (!URL.canParse(origin) || new URL(origin).origin !== origin)
      fail(`CUBBY_CAPTURE_ORIGINS: ${origin} is not an origin`);
    const url = new URL(origin);
    if (url.protocol !== "https:")
      fail(`CUBBY_CAPTURE_ORIGINS: ${origin} is not https`);
    if (isLocalHost(url.hostname))
      fail(`CUBBY_CAPTURE_ORIGINS: ${origin} is a local origin`);
  }
  return origins;
}

async function listFiles(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true, recursive: true });
  return entries
    .filter((entry) => entry.isFile())
    .map((entry) => relative(dir, join(entry.parentPath, entry.name)));
}

/** The built tree a store upload must contain, and must not. */
async function verifyRelease(origins: string[]) {
  const manifest = JSON.parse(
    await readFile(join(dist, "manifest.json"), "utf8"),
  ) as {
    key?: string;
    content_security_policy?: { extension_pages?: string };
  };
  if (typeof manifest.key !== "string" || manifest.key.length < 100)
    fail("dist/manifest.json is missing the pinned public key");
  const required = [
    "manifest.json",
    "build-info.json",
    "brand.css",
    "orchard.css",
    "browser-domains.js",
    "capture-origins.js",
  ];
  // A build that runs WebAssembly must ship its module, never fetch one.
  if (
    manifest.content_security_policy?.extension_pages?.includes(
      "'wasm-unsafe-eval'",
    )
  )
    required.push("wasm/cubby_capture_bg.wasm");
  const missing = required.filter((file) => !existsSync(join(dist, file)));
  if (missing.length > 0) fail(`dist/ is missing ${missing.join(", ")}`);

  const stray = (await listFiles(dist)).filter(
    (file) =>
      file.endsWith(".map") ||
      file.endsWith(".ts") ||
      /(^|[/.])(test|spec)s?([/.]|$)/u.test(file),
  );
  if (stray.length > 0)
    fail(`dist/ holds files a store upload must not: ${stray.join(", ")}`);

  const built = await readFile(join(dist, "capture-origins.js"), "utf8");
  if (!built.includes(JSON.stringify(origins)))
    fail("dist/capture-origins.js does not match CUBBY_CAPTURE_ORIGINS");
  if (!built.includes("export const ALLOW_LOCAL_ORIGINS = false;"))
    fail(
      "dist/capture-origins.js must disable local origins in release builds",
    );
  if (!built.includes("export const UPDATER_ENABLED = true;"))
    fail("dist/capture-origins.js must enable the updater in release builds");
}

function workingTreeDirty() {
  try {
    return (
      execFileSync("git", ["-C", root, "status", "--porcelain"], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      }).trim() !== ""
    );
  } catch {
    return false;
  }
}

const origins = release ? releaseOrigins() : [];

const build = spawnSync(process.execPath, [join(root, "scripts/build.ts")], {
  stdio: jsonOut ? ["ignore", "pipe", "inherit"] : "inherit",
  env: {
    ...process.env,
    ...(release ? { CUBBY_CAPTURE_RELEASE: "1" } : {}),
  },
});
if (build.status !== 0) {
  if (jsonOut && build.stdout) process.stderr.write(build.stdout);
  process.exit(build.status ?? 1);
}

if (release) await verifyRelease(origins);

const { version } = JSON.parse(
  await readFile(join(dist, "manifest.json"), "utf8"),
) as { version: string };
const out = join(root, "out");
const stagingArchive = join(
  out,
  `cubby-capture-${version}${release ? "-release" : ""}.zip`,
);
await mkdir(out, { recursive: true });
await rm(stagingArchive, { force: true });
const zip = spawnSync("zip", ["-r", "-X", "-q", stagingArchive, "."], {
  cwd: dist,
  stdio: "inherit",
});
if (zip.status !== 0) process.exit(zip.status ?? 1);

if (!release) {
  console.log(stagingArchive);
} else {
  const bytes = await readFile(stagingArchive);
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const digestArchive = join(out, `cubby-capture-${sha256}.zip`);
  await rm(digestArchive, { force: true });
  const { rename } = await import("node:fs/promises");
  await rename(stagingArchive, digestArchive);
  if (workingTreeDirty() && !jsonOut)
    console.warn(
      "package: warning: the working tree has uncommitted changes, so the build label says dirty",
    );
  if (jsonOut) {
    console.log(
      JSON.stringify({
        zip: digestArchive,
        assetName: `cubby-capture-${sha256}.zip`,
        sha256,
        size: bytes.length,
        version,
        origins,
      }),
    );
  } else {
    console.log(`zip:     ${digestArchive}`);
    console.log(`sha256:  ${sha256}`);
    console.log(`size:    ${bytes.length}`);
    console.log(`version: ${version}`);
    console.log(`origins: ${origins.join(", ")}`);
  }
}
