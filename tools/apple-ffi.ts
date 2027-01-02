import { execFileSync, spawnSync } from "node:child_process";
import {
  closeSync,
  cpSync,
  mkdirSync,
  openSync,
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

function hasContents(path: string): boolean {
  const info = statSync(path, { throwIfNoEntry: false });
  return !!info?.isFile() && info.size > 0;
}

function isValidFfiOutput(
  framework: string,
  shim: string,
  key: string,
  targets: string,
): boolean {
  const sliceNames: Record<string, string> = {
    device: "ios-arm64",
    sim: "ios-arm64-simulator",
    mac: "macos-arm64",
  };
  try {
    const slices = targets === "all" ? SLICES : targets.split(",");
    return (
      readFileSync(join(framework, ".fingerprint"), "utf8").trim() === key &&
      hasContents(shim) &&
      hasContents(join(framework, "Info.plist")) &&
      slices.every((slice) => {
        const platform = sliceNames[slice];
        if (!platform) return false;
        const directory = join(framework, platform);
        const headers = join(directory, "Headers");
        return (
          hasContents(join(directory, "libcubby_ffi.a")) &&
          hasContents(join(headers, "module.modulemap")) &&
          readdirSync(headers).some(
            (name) => name.endsWith(".h") && hasContents(join(headers, name)),
          )
        );
      })
    );
  } catch {
    return false;
  }
}

function isValidFfiCacheEntry(
  entryDir: string,
  key: string,
  targets: string,
): boolean {
  return isValidFfiOutput(
    join(entryDir, "CubbyFFI.xcframework"),
    join(entryDir, "cubby_ffi.swift"),
    key,
    targets,
  );
}

function restoreFfiFromCache(
  entryDir: string,
  frameworkDir: string,
  shimPath: string,
): void {
  mkdirSync(dirname(frameworkDir), { recursive: true });
  const tempFramework = `${frameworkDir}.${process.pid}.tmp`;
  const tempShim = `${shimPath}.${process.pid}.tmp`;
  rmSync(tempFramework, { recursive: true, force: true });
  try {
    const shim = readFileSync(join(entryDir, "cubby_ffi.swift"));
    let shimMatches = false;
    try {
      shimMatches = readFileSync(shimPath).equals(shim);
    } catch {
      // The replacement will supply the missing or unreadable shim.
    }
    if (!shimMatches) {
      mkdirSync(dirname(shimPath), { recursive: true });
      writeFileSync(tempShim, shim);
    }
    cpSync(join(entryDir, "CubbyFFI.xcframework"), tempFramework, {
      recursive: true,
      force: true,
    });
    const fingerprintPath = join(tempFramework, ".fingerprint");
    const fingerprint = readFileSync(fingerprintPath);
    rmSync(fingerprintPath);
    rmSync(frameworkDir, { recursive: true, force: true });
    renameSync(tempFramework, frameworkDir);
    if (!shimMatches) renameSync(tempShim, shimPath);
    // Publish the marker only after the matching framework and shim are installed.
    writeFileSync(join(frameworkDir, ".fingerprint"), fingerprint);
  } finally {
    rmSync(tempFramework, { recursive: true, force: true });
    rmSync(tempShim, { force: true });
  }
  const now = new Date();
  try {
    utimesSync(entryDir, now, now);
  } catch {
    // Best-effort LRU touch.
  }
  console.log("apple-ffi: restored CubbyFFI.xcframework from cache");
}

export function listStaleCacheEntries(
  cacheRoot: string,
  keepEntryName: string,
  namePattern: RegExp,
  maxEntries: number,
): { name: string; fullPath: string; mtimeMs: number }[] {
  const entries = readdirSync(cacheRoot, { withFileTypes: true })
    .filter(
      (entry) =>
        entry.isDirectory() &&
        entry.name !== keepEntryName &&
        namePattern.test(entry.name),
    )
    .map((entry) => {
      const fullPath = join(cacheRoot, entry.name);
      let mtimeMs = 0;
      try {
        mtimeMs = statSync(fullPath).mtimeMs;
      } catch {
        // Ignore races with concurrent pruners.
      }
      return { name: entry.name, fullPath, mtimeMs };
    })
    .sort((a, b) => b.mtimeMs - a.mtimeMs);
  return entries.slice(Math.max(0, maxEntries - 1));
}

function pruneAppleFfiCache(
  cacheRoot: string,
  keepEntryName: string,
  maxEntries = MAX_APPLE_FFI_CACHE_ENTRIES,
): void {
  try {
    for (const stale of listStaleCacheEntries(
      cacheRoot,
      keepEntryName,
      /^[a-f0-9]{32}$/,
      maxEntries,
    )) {
      rmSync(stale.fullPath, { recursive: true, force: true });
    }
  } catch {
    // Cache pruning is best-effort.
  }
}

function withDarwinFfiLock<T>(lockPath: string, run: () => T): T {
  const descriptor = openSync(lockPath, "a");
  try {
    // Perl's `flock` blocks in the kernel without spinning a CPU core like macOS `lockf`.
    const { error, signal, status } = spawnSync(
      "/usr/bin/perl",
      [
        "-MFcntl=:flock",
        "-e",
        'open(my $file, ">>&=", 3) or die; exit(flock($file, LOCK_EX) ? 0 : 1)',
      ],
      { stdio: ["ignore", "ignore", "ignore", descriptor] },
    );
    if (error) throw error;
    if (signal) throw new Error(`Lock helper terminated by ${signal}`);
    if (status !== 0)
      throw new Error(`Could not lock ${lockPath} (flock exited ${status})`);
    return run();
  } finally {
    closeSync(descriptor);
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
    isValidFfiOutput(frameworkDir, shimPath, key, targets)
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
  if (isValidFfiCacheEntry(entryDir, key, targets)) {
    try {
      restoreFfiFromCache(entryDir, frameworkDir, shimPath);
      return "restored";
    } catch (error) {
      console.warn(
        `apple-ffi: could not restore ${entryDir}; rebuilding`,
        error,
      );
    }
  }

  mkdirSync(cacheRoot, { recursive: true });
  const buildOrRestore = (): "current" | "restored" | "built" => {
    if (
      mode === undefined &&
      isValidFfiOutput(frameworkDir, shimPath, key, targets)
    ) {
      console.log("apple-ffi: CubbyFFI.xcframework is current");
      return "current";
    }
    if (isValidFfiCacheEntry(entryDir, key, targets)) {
      try {
        restoreFfiFromCache(entryDir, frameworkDir, shimPath);
        return "restored";
      } catch (error) {
        console.warn(
          `apple-ffi: could not restore ${entryDir}; rebuilding`,
          error,
        );
      }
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
      if (isValidFfiCacheEntry(stageDir, key, targets)) {
        rmSync(entryDir, { recursive: true, force: true });
        renameSync(stageDir, entryDir);
        pruneAppleFfiCache(cacheRoot, entryName, options.maxEntries);
      }
    } catch (error) {
      console.warn(`apple-ffi: could not populate ${entryDir}`, error);
    } finally {
      rmSync(stageDir, { recursive: true, force: true });
    }
    return "built";
  };

  // Serialize concurrent cold worktrees on macOS via kernel-blocking flock so
  // only one checkout compiles a missing key and later waiters restore it.
  if (
    process.platform === "darwin" &&
    !env.CUBBY_APPLE_FFI_LOCKED &&
    !options.build
  ) {
    return withDarwinFfiLock(
      join(cacheRoot, `${entryName}.lock`),
      buildOrRestore,
    );
  }

  return buildOrRestore();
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
