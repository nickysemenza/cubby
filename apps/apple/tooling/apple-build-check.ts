#!/usr/bin/env node
// Node builtins-only Apple build/test check runner so macOS CI can run
// `apple:host-tests` and `apple:simulator-build` without `pnpm install`.
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { runSyncChecked } from "cubby/tooling/run";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const APPLE = join(ROOT, "apps/apple");
const PROJECT = join(APPLE, "Cubby.xcodeproj");
const SAFARI_PROJECT = join(APPLE, "CubbySafariCheck.xcodeproj");
const DERIVED = join(APPLE, "DerivedData");
const XCODE_BUILD_LOCK = "/tmp/cubby-xcode-build.lock";

/** Serialize local Apple builds (`xcodebuild`, `swift`) across worktrees via macOS's built-in `lockf`. */
export const lockedAppleCommand = (
  program: string,
  args: readonly string[],
  ci = !!process.env.CI,
): [string, string[]] =>
  ci || process.platform !== "darwin"
    ? [program, [...args]]
    : ["/usr/bin/lockf", ["-k", XCODE_BUILD_LOCK, program, ...args]];

/** Serialize local `xcodebuild` across worktrees via macOS's built-in `lockf`. */
export const xcodebuildCommand = (
  args: readonly string[],
  ci = !!process.env.CI,
): [string, string[]] => lockedAppleCommand("xcodebuild", args, ci);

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
  // Only prefix-map third-party SourcePackages. Enabling project prefix mapping
  // or mapping `apps/apple` rewrites `#filePath` in Swift tests to `/^apple/...`,
  // breaking fixture and source-root lookups in host tests.
  `SWIFT_OTHER_PREFIX_MAPPINGS=${sourcePackages}=/^packages`,
  "CLANG_ENABLE_PREFIX_MAPPING=YES",
  `CLANG_OTHER_PREFIX_MAPPINGS=${sourcePackages}=/^packages`,
  // Host tests and the iOS simulator build share one CAS (~1.9G uncompressed);
  // local multi-worktree work needs headroom beyond 10G to avoid evictions.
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

export const runBuildCheck = (scope: string | undefined) => {
  if (scope !== "host" && scope !== "app" && scope !== "safari")
    throw new Error("build-check requires host, safari, or app");
  // `checkApple` and CI already ran codegen before invoking `build-check`.
  process.env.CUBBY_GENERATE_DONE = "1";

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

  const host = scope === "host";
  build(
    host ? "Cubby-Host-Tests" : "Cubby-iOS-Check",
    host,
    host ? join(APPLE, "DerivedData-Host") : DERIVED,
    host ? "test" : "build-for-testing",
  );
};

function build(
  scheme: string,
  mac: boolean,
  derived: string,
  action: string,
  project = PROJECT,
) {
  const ci = !!process.env.CI;
  const [command, args] = xcodebuildCommand(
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
      "-showBuildTimingSummary",
      "CODE_SIGNING_ALLOWED=NO",
      // `build-for-testing` also compiles `Cubby-iOS-Tests`; no simulator tests run.
      action,
    ],
    ci,
  );
  // xcodebuild hides its own environment from the test process and forwards only
  // TEST_RUNNER_* names, without the prefix. Tests read CI to pick time budgets.
  runSyncChecked(
    command,
    args,
    ROOT,
    ci ? { ...process.env, TEST_RUNNER_CI: "true" } : undefined,
  );
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  runBuildCheck(process.argv[2]);
}
