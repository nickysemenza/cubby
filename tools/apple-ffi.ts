import { execFileSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { ROOT, command, rustFingerprint } from "./rust-fingerprint.ts";

const SLICES = ["device", "sim", "mac"];
const MAX_APPLE_FFI_CACHE_ENTRIES = 8;

/**
 * `all`, or a comma-separated subset of the build-rust.sh slices: PR CI's
 * simulator build needs only `sim` and its macOS host tests only `mac`;
 * TestFlight archives build `device` or `mac` alone.
 */
function checkAppleFfiTargets(targets: string) {
  const slices = targets === "all" ? SLICES : targets.split(",");
  if (
    slices.some((slice) => !SLICES.includes(slice)) ||
    new Set(slices).size !== slices.length
  )
    throw new Error(
      `CUBBY_FFI_TARGETS must be all or a comma-separated subset of ${SLICES.join(",")}, got ${targets}`,
    );
}

export function appleFfiFingerprint(
  profile = process.env.CUBBY_FFI_PROFILE ?? "release",
  targets = process.env.CUBBY_FFI_TARGETS ?? "all",
) {
  checkAppleFfiTargets(targets);
  // The bindgen package generates the gitignored Swift shim, so its graph is
  // an input of the artifact even though it never links into a slice.
  return rustFingerprint(
    join(ROOT, "Cargo.toml"),
    ["cubby-ffi", "cubby-ffi-bindgen"],
    [
      readFileSync(fileURLToPath(import.meta.url), "utf8"),
      readFileSync(join(ROOT, "apps/apple/tooling/build-rust.sh"), "utf8"),
      command("xcodebuild", ["-version"]),
      command("uname", ["-m"]),
      `profile=${profile}`,
      `targets=${targets}`,
    ],
  );
}

/**
 * The uniffi-bindgen executable alone: its own Cargo closure, compiler and
 * build script, never cubby-ffi's sources or the FFI target set. CI caches the
 * tool under this key so an FFI rebuild skips compiling uniffi_bindgen. The
 * target directory is an output location, not an input, so every FFI job
 * shares one tool.
 */
const uniffiBindgenFingerprint = () =>
  rustFingerprint(
    join(ROOT, "Cargo.toml"),
    ["cubby-ffi-bindgen"],
    [
      readFileSync(fileURLToPath(import.meta.url), "utf8"),
      readFileSync(join(ROOT, "apps/apple/tooling/build-rust.sh"), "utf8"),
      command("uname", ["-m"]),
    ],
    [],
    ["CARGO_TARGET_DIR"],
  );

function writeFileIfChanged(path: string, content: Buffer): void {
  try {
    if (readFileSync(path).equals(content)) return;
  } catch {
    // Missing or unreadable: write fresh.
  }
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}

function isValidFfiCacheEntry(entryDir: string, key: string): boolean {
  const cachedMarker = join(entryDir, "CubbyFFI.xcframework/.fingerprint");
  const cachedShim = join(entryDir, "cubby_ffi.swift");
  if (!existsSync(cachedMarker) || !existsSync(cachedShim)) return false;
  try {
    return readFileSync(cachedMarker, "utf8").trim() === key;
  } catch {
    return false;
  }
}

function restoreFfiFromCache(
  entryDir: string,
  frameworkDir: string,
  shimPath: string,
): void {
  mkdirSync(dirname(frameworkDir), { recursive: true });
  const tempFramework = `${frameworkDir}.${process.pid}.tmp`;
  rmSync(tempFramework, { recursive: true, force: true });
  try {
    cpSync(join(entryDir, "CubbyFFI.xcframework"), tempFramework, {
      recursive: true,
      force: true,
    });
    rmSync(frameworkDir, { recursive: true, force: true });
    renameSync(tempFramework, frameworkDir);
  } catch (error) {
    rmSync(tempFramework, { recursive: true, force: true });
    throw error;
  }
  // Preserve shim mtime when bytes match so Xcode skips unnecessary recompiles.
  writeFileIfChanged(shimPath, readFileSync(join(entryDir, "cubby_ffi.swift")));
  const now = new Date();
  try {
    utimesSync(entryDir, now, now);
  } catch {
    // Best-effort LRU touch.
  }
  console.log("apple-ffi: restored CubbyFFI.xcframework from cache");
}

function pruneAppleFfiCache(
  cacheRoot: string,
  keepEntryName: string,
  maxEntries = MAX_APPLE_FFI_CACHE_ENTRIES,
): void {
  try {
    const entries = readdirSync(cacheRoot, { withFileTypes: true })
      .filter(
        (entry) =>
          entry.isDirectory() &&
          !entry.name.startsWith(".") &&
          !entry.name.endsWith(".lock"),
      )
      .map((entry) => {
        const fullPath = join(cacheRoot, entry.name);
        let mtimeMs = 0;
        try {
          mtimeMs = statSync(fullPath).mtimeMs;
        } catch {
          // Ignore concurrent pruners.
        }
        return { name: entry.name, fullPath, mtimeMs };
      })
      .sort((a, b) => b.mtimeMs - a.mtimeMs);
    for (const stale of entries.slice(maxEntries)) {
      if (stale.name === keepEntryName) continue;
      rmSync(stale.fullPath, { recursive: true, force: true });
    }
  } catch {
    // Cache pruning is best-effort.
  }
}

export interface AppleFfiCacheOptions {
  root?: string;
  cacheRoot?: string;
  env?: NodeJS.ProcessEnv;
  key?: string;
  profile?: string;
  targets?: string;
  maxEntries?: number;
  build?: (profile: string, targets: string) => void;
}

/**
 * Prepare `CubbyFFI.xcframework` and `cubby_ffi.swift`, reusing a host-wide
 * content-addressed cache under `~/.cache/cubby/apple-ffi` across local
 * worktrees. Bypassed in CI, under `CUBBY_FRESH`, or on explicit `--build`.
 */
export function prepareAppleFfiWithCache(
  mode: "--build" | undefined,
  options: AppleFfiCacheOptions = {},
): "current" | "restored" | "built" | "bypassed" {
  const env = options.env ?? process.env;
  const root = options.root ?? ROOT;
  const profile = options.profile ?? env.CUBBY_FFI_PROFILE ?? "release";
  const targets = options.targets ?? env.CUBBY_FFI_TARGETS ?? "all";
  const key = options.key ?? appleFfiFingerprint(profile, targets);
  const frameworkDir = join(
    root,
    "apps/apple/CubbyKit/Frameworks/CubbyFFI.xcframework",
  );
  const marker = join(frameworkDir, ".fingerprint");
  const shimPath = join(
    root,
    "apps/apple/CubbyKit/Sources/CubbyFFI/cubby_ffi.swift",
  );
  if (
    mode === undefined &&
    existsSync(shimPath) &&
    existsSync(marker) &&
    readFileSync(marker, "utf8").trim() === key
  ) {
    // Avoid touching shim mtimes and triggering native recompilation.
    console.log("apple-ffi: CubbyFFI.xcframework is current");
    return "current";
  }

  const runBuild =
    options.build ??
    ((buildProfile: string, buildTargets: string) => {
      execFileSync(
        join(root, "apps/apple/tooling/build-rust.sh"),
        ["--profile", buildProfile, "--targets", buildTargets],
        { cwd: root, stdio: "inherit", env },
      );
    });

  if (
    mode === "--build" ||
    env.CI ||
    env.CUBBY_FRESH ||
    env.CUBBY_APPLE_FFI_CACHE === "off"
  ) {
    runBuild(profile, targets);
    writeFileSync(marker, `${key}\n`);
    return "bypassed";
  }

  const cacheRoot =
    options.cacheRoot ??
    env.CUBBY_APPLE_FFI_CACHE_DIR ??
    join(homedir(), ".cache/cubby/apple-ffi");
  const entryName = key.slice(0, 32);
  const entryDir = join(cacheRoot, entryName);
  if (isValidFfiCacheEntry(entryDir, key)) {
    restoreFfiFromCache(entryDir, frameworkDir, shimPath);
    return "restored";
  }

  mkdirSync(cacheRoot, { recursive: true });
  // Serialize concurrent cold worktrees on macOS via built-in lockf so only
  // one checkout compiles a missing key and later waiters restore it.
  if (
    process.platform === "darwin" &&
    !env.CUBBY_APPLE_FFI_LOCKED &&
    !options.build
  ) {
    execFileSync(
      "/usr/bin/lockf",
      [
        "-k",
        join(cacheRoot, `${entryName}.lock`),
        process.execPath,
        join(root, "tools/ensure.ts"),
        "apple-ffi",
      ],
      {
        cwd: root,
        stdio: "inherit",
        env: { ...env, CUBBY_APPLE_FFI_LOCKED: "1" },
      },
    );
    return "built";
  }

  runBuild(profile, targets);
  writeFileSync(marker, `${key}\n`);

  const stageDir = join(
    cacheRoot,
    `.tmp-${entryName}-${process.pid}-${Date.now()}`,
  );
  try {
    mkdirSync(stageDir, { recursive: true });
    cpSync(frameworkDir, join(stageDir, "CubbyFFI.xcframework"), {
      recursive: true,
      force: true,
    });
    cpSync(shimPath, join(stageDir, "cubby_ffi.swift"), { force: true });
    if (isValidFfiCacheEntry(stageDir, key)) {
      rmSync(entryDir, { recursive: true, force: true });
      renameSync(stageDir, entryDir);
      pruneAppleFfiCache(cacheRoot, entryName, options.maxEntries);
    } else {
      rmSync(stageDir, { recursive: true, force: true });
    }
  } catch {
    rmSync(stageDir, { recursive: true, force: true });
  }
  return "built";
}

/**
 * With no mode, builds only when the framework's marker names another
 * fingerprint. The native output stays out of the task cache: restoring it
 * would touch the shim and framework Xcode compiles against.
 */
export function prepareAppleFfi(
  mode: "--build" | "--bindgen-fingerprint" | undefined,
) {
  if (mode === "--bindgen-fingerprint") {
    console.log(uniffiBindgenFingerprint());
    return;
  }
  prepareAppleFfiWithCache(mode);
}
