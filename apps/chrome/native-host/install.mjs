#!/usr/bin/env node
/**
 * Registers the `com.cubby.capture` Chrome Native Messaging host manifest on
 * macOS or Linux for one unpacked or store Chrome extension ID.
 *
 * Writes a tiny launcher script under `~/.cache/cubby-capture/run-host.sh`
 * that invokes Node by absolute path so Chrome's launchd environment
 * on macOS (which lacks Homebrew/nvm on `PATH`) always finds Node.
 *
 * Usage:
 *   pnpm --dir apps/chrome native-host:install [chrome-extension-id] [--host-path <path>]
 */
import { createHash } from "node:crypto";
import {
  copyFileSync,
  readFileSync,
  realpathSync,
  accessSync,
  chmodSync,
  constants,
  mkdirSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir, platform } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const args = process.argv.slice(2);
if (args[0] === "--") args.shift();

function usage() {
  console.error(
    "Usage: pnpm --dir apps/chrome native-host:install [32-char-chrome-extension-id] [--host-path <path>]",
  );
  process.exit(1);
}

let extensionId;
let customHostPath = "";
for (let i = 0; i < args.length; i += 1) {
  const arg = args[i];
  if (arg === "--host-path") {
    const path = args[++i];
    if (customHostPath || !path?.trim() || path.startsWith("-")) usage();
    customHostPath = path;
  } else if (extensionId === undefined && !arg.startsWith("-")) {
    extensionId = arg.trim();
  } else {
    usage();
  }
}

const here = dirname(fileURLToPath(import.meta.url));
// Unpacked Capture and the updater use the same manifest key. Do not
// require a member to copy the ID from a previous installation.
if (extensionId === undefined) {
  const { key } = JSON.parse(
    readFileSync(join(here, "../manifest.json"), "utf8"),
  );
  extensionId = createHash("sha256")
    .update(Buffer.from(key, "base64"))
    .digest("hex")
    .slice(0, 32)
    .replace(/[0-9a-f]/gu, (digit) =>
      String.fromCharCode(97 + Number.parseInt(digit, 16)),
    );
}
if (!/^[a-p]{32}$/u.test(extensionId)) usage();

const hostPath = resolve(customHostPath || join(here, "host.mjs"));
try {
  if (!statSync(hostPath).isFile()) {
    console.error(`Native host path is not a regular file: ${hostPath}`);
    process.exit(1);
  }
  accessSync(hostPath, constants.R_OK);
} catch {
  console.error(`Native host script not readable at ${hostPath}`);
  process.exit(1);
}

const shellQuote = (value) => `'${String(value).replaceAll("'", "'\\''")}'`;
const cacheDir = join(homedir(), ".cache", "cubby-capture");
mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
chmodSync(cacheDir, 0o700);
// The installing worktree can disappear immediately after merge.
const installedHost = join(cacheDir, "host.mjs");
if (!customHostPath && hostPath !== installedHost)
  copyFileSync(hostPath, installedHost);
const launcherPath = join(cacheDir, "run-host.sh");
// Homebrew removes the old Cellar directory on upgrade. Follow the stable
// formula link only if it resolves to the exact Node running this installer.
function launcherNode() {
  const node = process.execPath;
  const match = node.match(
    /^(.+)\/Cellar\/(node(?:@\d+)?)\/[^/]+\/bin\/node$/u,
  );
  if (!match) return node;
  const stable = join(match[1], "opt", match[2], "bin", "node");
  try {
    if (realpathSync(stable) === node) return stable;
  } catch {
    // An unlinked formula has no usable alias.
  }
  return node;
}

const launcher = [
  "#!/bin/sh",
  `exec ${shellQuote(launcherNode())} ${shellQuote(customHostPath ? hostPath : installedHost)} "$@"`,
  "",
].join("\n");
writeFileSync(launcherPath, launcher, { encoding: "utf8", mode: 0o755 });
chmodSync(launcherPath, 0o755);

const hostDir =
  platform() === "darwin"
    ? join(
        homedir(),
        "Library",
        "Application Support",
        "Google",
        "Chrome",
        "NativeMessagingHosts",
      )
    : join(homedir(), ".config", "google-chrome", "NativeMessagingHosts");

mkdirSync(hostDir, { recursive: true });
const manifestPath = join(hostDir, "com.cubby.capture.json");
const manifest = {
  name: "com.cubby.capture",
  description: "Local bridge for Cubby Capture Chrome extension",
  path: launcherPath,
  type: "stdio",
  allowed_origins: [`chrome-extension://${extensionId}/`],
};

writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + "\n", "utf8");
console.log(`Installed Native Messaging launcher at ${launcherPath}`);
console.log(`Installed Native Messaging host manifest at ${manifestPath}`);
console.log(`Reload Cubby Capture in chrome://extensions to connect.`);
