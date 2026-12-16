#!/usr/bin/env node
// Node builtins-only Apple build/test check runner so macOS CI can run
// `apple:host-tests` and `apple:simulator-build` without `pnpm install`.
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { runSyncChecked } from "cubby/tooling/run";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const APPLE = join(ROOT, "apps/apple");
const PROJECT = join(APPLE, "Cubby.xcodeproj");
const SAFARI_PROJECT = join(APPLE, "CubbySafariCheck.xcodeproj");
const DERIVED = join(APPLE, "DerivedData");
const XCODE_BUILD_LOCK_DIR = "/tmp/cubby-xcode-build.lock";
const XCODE_BUILD_LOCK_OWNER_ENV = "CUBBY_XCODE_BUILD_LOCK_OWNER";
const LOCK_INIT_GRACE_MS = 15_000;

function pidAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error instanceof Error && "code" in error && error.code === "EPERM";
  }
}

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function readLockOwnerPid(lockDir: string): number | undefined {
  try {
    const raw = JSON.parse(
      readFileSync(join(lockDir, "owner.json"), "utf8"),
    ) as { pid?: unknown };
    return typeof raw.pid === "number" ? raw.pid : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Serializes local `xcodebuild` invocations across all worktrees and threads on
 * this Mac using a Node builtins-only directory lock (safe in CI without
 * `pnpm install`). Re-entrant within the same owner process tree.
 */
export function acquireAppleBuildLock(
  label: string,
  lockDir = XCODE_BUILD_LOCK_DIR,
): () => void {
  if (process.env.CI) return () => {};
  const priorOwner = process.env[XCODE_BUILD_LOCK_OWNER_ENV];
  if (priorOwner && pidAlive(Number(priorOwner))) return () => {};

  let announcedWait = false;
  for (;;) {
    try {
      mkdirSync(lockDir);
      writeFileSync(
        join(lockDir, "owner.json"),
        JSON.stringify({
          pid: process.pid,
          label,
          startedAt: new Date().toISOString(),
        }),
      );
      break;
    } catch (error) {
      if (!(
        error instanceof Error &&
        "code" in error &&
        error.code === "EEXIST"
      ))
        throw error;
      const holderPid = readLockOwnerPid(lockDir);
      if (holderPid !== undefined && !pidAlive(holderPid)) {
        rmSync(lockDir, { recursive: true, force: true });
        continue;
      }
      if (holderPid === undefined) {
        try {
          const ageMs = Date.now() - statSync(lockDir).mtimeMs;
          if (ageMs > LOCK_INIT_GRACE_MS) {
            rmSync(lockDir, { recursive: true, force: true });
            continue;
          }
        } catch {
          continue;
        }
      }
      if (!announcedWait) {
        announcedWait = true;
        process.stdout.write(
          `[apple] Waiting for Xcode build lock (${lockDir}, held by PID ${holderPid ?? "unknown"})\n`,
        );
      }
      sleepSync(1000);
    }
  }

  process.env[XCODE_BUILD_LOCK_OWNER_ENV] = String(process.pid);
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    process.off("exit", release);
    if (readLockOwnerPid(lockDir) === process.pid) {
      rmSync(lockDir, { recursive: true, force: true });
    }
    if (priorOwner === undefined)
      delete process.env[XCODE_BUILD_LOCK_OWNER_ENV];
    else process.env[XCODE_BUILD_LOCK_OWNER_ENV] = priorOwner;
  };
  process.once("exit", release);
  return release;
}

// Package checkouts and build databases stay checkout-local. Only the compiler's
// content-addressed cache is shared, so concurrent branches never share outputs.
export const appleBuildArguments = (
  apple: string,
  derived: string,
  ci = !!process.env.CI,
  sourcePackages = join(apple, "SourcePackages"),
  casPath = ci
    ? join(apple, "DerivedData/CompilationCache.noindex")
    : join(homedir(), "Library/Caches/cubby/xcode"),
) => [
  // Leave CPU headroom for interactive work on a developer Mac.
  ...(ci ? [] : ["-jobs", "2"]),
  "-derivedDataPath",
  derived,
  "-clonedSourcePackagesDirPath",
  sourcePackages,
  "-skipMacroValidation",
  "COMPILATION_CACHE_ENABLE_CACHING=YES",
  "SWIFT_ENABLE_PREFIX_MAPPING=YES",
  "SWIFT_ENABLE_PROJECT_PREFIX_MAPPING=YES",
  // Map SourcePackages before apps/apple so remote packages stay under
  // /^packages while local path packages (CubbyKit, CubbyFeatures, App) hit the
  // shared CAS across worktrees.
  `SWIFT_OTHER_PREFIX_MAPPINGS=${sourcePackages}=/^packages ${apple}=/^apple`,
  "CLANG_ENABLE_PREFIX_MAPPING=YES",
  "CLANG_ENABLE_PROJECT_PREFIX_MAPPING=YES",
  `CLANG_OTHER_PREFIX_MAPPINGS=${sourcePackages}=/^packages ${apple}=/^apple`,
  // Host tests and the iOS simulator build share one CAS (~1.9G uncompressed);
  // local multi-worktree work needs headroom beyond 10G to avoid thrashing.
  `COMPILATION_CACHE_LIMIT_SIZE=${ci ? "2G" : "20G"}`,
  `COMPILATION_CACHE_CAS_PATH=${casPath}`,
  "COMPILER_INDEX_STORE_ENABLE=NO",
];

const verifySafariBundle = (appexPath: string, macOS: boolean) => {
  const infoPlist = macOS
    ? join(appexPath, "Contents/Info.plist")
    : join(appexPath, "Info.plist");
  const resourcesRoot = macOS
    ? join(appexPath, "Contents/Resources")
    : appexPath;
  const readKey = (key: string) =>
    execFileSync("plutil", ["-extract", key, "raw", "-o", "-", infoPlist], {
      encoding: "utf8",
    }).trim();
  const service = readKey("CubbySessionService");
  const identifier = readKey("CFBundleIdentifier");
  if (
    !identifier.endsWith(".SafariExtension") ||
    service !== identifier.replace(/\.SafariExtension$/u, ".session")
  )
    throw new Error(`Invalid CubbySessionService in ${infoPlist}`);
  const displayName = readKey("CFBundleDisplayName");
  const keychainGroup = readKey("CubbySharedKeychainGroup");
  if (!displayName) {
    throw new Error(`${infoPlist} is missing CFBundleDisplayName`);
  }
  if (!keychainGroup || keychainGroup.startsWith("$(")) {
    throw new Error(
      `${infoPlist} has unresolved CubbySharedKeychainGroup: ${keychainGroup}`,
    );
  }
  for (const file of [
    "manifest.json",
    "background.js",
    "icon.svg",
    "wasm/cubby_capture_bg.wasm",
  ]) {
    const fullPath = join(resourcesRoot, file);
    if (!existsSync(fullPath)) {
      throw new Error(`Missing Safari extension resource ${fullPath}`);
    }
  }
};

type BuildCheckOptions = {
  onlyTesting?: readonly string[];
};

export const runBuildCheck = (
  scope: string | undefined,
  options: BuildCheckOptions = {},
) => {
  if (
    scope !== "host" &&
    scope !== "app" &&
    scope !== "safari" &&
    scope !== "mac"
  )
    throw new Error("build-check requires host, safari, app, or mac");
  const onlyTesting = options.onlyTesting ?? [];
  if (onlyTesting.length > 0 && scope !== "host")
    throw new Error("--only-testing is only supported for host build-check");
  // `checkApple` and CI already ran codegen before invoking `build-check`.
  process.env.CUBBY_GENERATE_DONE = "1";

  const release = acquireAppleBuildLock(`build-check:${scope}`);
  try {
    if (scope === "safari") {
      // These targets share the app's build settings and sources, and have no
      // Swift package dependencies. Avoid loading the app's package graph.
      runSyncChecked(
        "xcodegen",
        ["generate", "--spec", join(APPLE, "safari-check.yml"), "--use-cache"],
        ROOT,
      );
      const derived = join(APPLE, "DerivedData-Safari");
      for (const platform of ["macOS", "iOS"]) {
        const mac = platform === "macOS";
        const scheme = `CubbySafariExtension-${platform}`;
        build(scheme, mac, derived, "build", SAFARI_PROJECT);
        const config = mac ? "Debug" : "Debug-iphonesimulator";
        verifySafariBundle(
          join(derived, "Build/Products", config, scheme + ".appex"),
          mac,
        );
      }
      return;
    }

    if (scope === "mac") {
      // Keep unsigned check output out of `DerivedData` so team-signed
      // `pnpm apple mac` installs never pick up an ad-hoc bundle.
      build("Cubby-macOS", true, join(APPLE, "DerivedData-Mac"), "build");
      return;
    }

    const host = scope === "host";
    build(
      host ? "Cubby-Host-Tests" : "Cubby-iOS-Check",
      host,
      host ? join(APPLE, "DerivedData-Host") : DERIVED,
      host ? "test" : "build-for-testing",
      PROJECT,
      onlyTesting,
    );
  } finally {
    release();
  }
};

function build(
  scheme: string,
  mac: boolean,
  derived: string,
  action: string,
  project = PROJECT,
  onlyTesting: readonly string[] = [],
) {
  const ci = !!process.env.CI;
  runSyncChecked(
    "xcodebuild",
    [
      "-project",
      project,
      "-scheme",
      scheme,
      "-configuration",
      "Debug",
      "-destination",
      mac ? "platform=macOS,arch=arm64" : "generic/platform=iOS Simulator",
      ...appleBuildArguments(APPLE, derived, ci),
      "-onlyUsePackageVersionsFromResolvedFile",
      // Project-level EXCLUDED_ARCHS does not propagate to SwiftPM targets on a
      // generic simulator build; force arm64-only so SPM packages are not
      // compiled twice (arm64 + x86_64).
      ...(mac
        ? []
        : ["ARCHS=arm64", "ONLY_ACTIVE_ARCH=YES", "EXCLUDED_ARCHS=x86_64"]),
      // CI only verifies compilation/tests and never attaches a debugger.
      ...(ci ? ["GCC_GENERATE_DEBUGGING_SYMBOLS=NO"] : []),
      ...onlyTesting.map((target) => `-only-testing:${target}`),
      "-showBuildTimingSummary",
      "CODE_SIGNING_ALLOWED=NO",
      // `build-for-testing` also compiles `Cubby-iOS-Tests`; no simulator tests run.
      action,
    ],
    ROOT,
  );
}

export function parseBuildCheckArgs(argv: readonly string[]): {
  scope: string | undefined;
  onlyTesting: string[];
} {
  let scope: string | undefined;
  const onlyTesting: string[] = [];
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]!;
    if (arg === "--only-testing") {
      const value = argv[index + 1];
      if (!value) throw new Error("--only-testing requires a target value");
      onlyTesting.push(value);
      index += 1;
    } else if (arg.startsWith("--only-testing=")) {
      const value = arg.slice("--only-testing=".length);
      if (!value) throw new Error("--only-testing requires a target value");
      onlyTesting.push(value);
    } else if (arg.startsWith("-")) {
      throw new Error(`unknown build-check argument '${arg}'`);
    } else if (scope === undefined) {
      scope = arg;
    } else {
      throw new Error(`unexpected build-check argument '${arg}'`);
    }
  }
  return { scope, onlyTesting };
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  const { scope, onlyTesting } = parseBuildCheckArgs(process.argv.slice(2));
  runBuildCheck(scope, { onlyTesting });
}
