/**
 * Builds Cubby Capture locally (with production + localhost origins and updater
 * enabled) and atomically stages + activates it into the shared macOS Extension
 * directory (`~/Library/Application Support/Cubby Capture/Extension/`) as a
 * developer override (`source: "dev"` with `releaseFloor`).
 *
 * Usage:
 *   pnpm --dir apps/chrome sync
 */
import { spawnSync } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { copyFile, mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const dist = join(root, "dist");
const updaterSrc = join(root, "updater/CubbyCaptureUpdater.swift");
const updaterBuild = join(root, "updater/build.sh");
const builtBin = join(root, "out/cubby-capture-updater");
const supportDir =
  process.env["CUBBY_UPDATER_SUPPORT_DIR"] ||
  join(homedir(), "Library/Application Support/Cubby Capture");
const installedBin = join(supportDir, "bin/cubby-capture-updater");
const prodOrigins =
  process.env["CUBBY_CAPTURE_ORIGINS"] || "https://cubby.nickysemenza.com";

function runOrDie(
  cmd: string,
  args: string[],
  env: NodeJS.ProcessEnv = process.env,
) {
  const res = spawnSync(cmd, args, { stdio: "inherit", env });
  if (res.error) {
    console.error(res.error.message);
    process.exit(1);
  }
  if (res.status !== 0) process.exit(res.status ?? 1);
}

// 1. Build unpacked extension with prod + localhost origins and updater wired in.
runOrDie(process.execPath, [join(root, "scripts/build.ts")], {
  ...process.env,
  CUBBY_CAPTURE_ORIGINS: prodOrigins,
  CUBBY_CAPTURE_UPDATER: "1",
});

// 2. Ensure the native updater binary is compiled and registered for Chrome.
const needsBinaryBuild =
  !existsSync(builtBin) ||
  statSync(updaterSrc).mtimeMs > statSync(builtBin).mtimeMs;
if (needsBinaryBuild) {
  runOrDie("bash", [updaterBuild]);
}
const needsInstall =
  !existsSync(installedBin) ||
  statSync(builtBin).mtimeMs > statSync(installedBin).mtimeMs;
if (needsInstall) {
  await mkdir(dirname(installedBin), { recursive: true });
  await copyFile(builtBin, installedBin);
}
// Registration can fail after the binary is copied. Retry it on every sync.
runOrDie(installedBin, ["--install-host"]);

// 3. Stage & atomically swap `dist/` into `Extension/` as a dev override under update.lock.
runOrDie(installedBin, ["--stage-local", dist, "--activate"]);
console.log(
  `\nSynced dev build -> ${join(supportDir, "Extension")}\nReload Cubby Capture in chrome://extensions (or restart Chrome) to load it.`,
);
