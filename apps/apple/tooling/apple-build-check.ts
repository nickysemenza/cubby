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
const DERIVED = join(APPLE, "DerivedData");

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
  `SWIFT_OTHER_PREFIX_MAPPINGS=${sourcePackages}=/^packages`,
  "CLANG_ENABLE_PREFIX_MAPPING=YES",
  `CLANG_OTHER_PREFIX_MAPPINGS=${sourcePackages}=/^packages`,
  // Host tests and the iOS simulator build share one CAS (~1.9G uncompressed);
  // 1G causes the host-test run to evict simulator entries before the app build.
  `COMPILATION_CACHE_LIMIT_SIZE=${ci ? "2G" : "10G"}`,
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
  if (!existsSync(infoPlist)) {
    throw new Error(
      `Missing built Safari extension Info.plist at ${infoPlist}`,
    );
  }
  const readKey = (key: string) =>
    execFileSync("plutil", ["-extract", key, "raw", "-o", "-", infoPlist], {
      encoding: "utf8",
    }).trim();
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
  const ci = !!process.env.CI;
  const sourcePackages = join(APPLE, "SourcePackages");
  // `checkApple` and CI already ran codegen before invoking `build-check`.
  process.env.CUBBY_GENERATE_DONE = "1";

  if (scope === "safari") {
    const derived = join(APPLE, "DerivedData-Safari");
    const common = [
      "-project",
      PROJECT,
      "-configuration",
      "Debug",
      ...appleBuildArguments(APPLE, derived, ci, sourcePackages),
      ...(ci ? ["GCC_GENERATE_DEBUGGING_SYMBOLS=NO"] : []),
      "CODE_SIGNING_ALLOWED=NO",
    ];
    runSyncChecked(
      "xcodebuild",
      [
        ...common,
        "-scheme",
        "CubbySafariExtension-macOS",
        "-destination",
        "platform=macOS,arch=arm64",
        "build",
      ],
      ROOT,
    );
    runSyncChecked(
      "xcodebuild",
      [
        ...common,
        "-scheme",
        "CubbySafariExtension-iOS",
        "-destination",
        "generic/platform=iOS Simulator",
        "ARCHS=arm64",
        "ONLY_ACTIVE_ARCH=YES",
        "EXCLUDED_ARCHS=x86_64",
        "build",
      ],
      ROOT,
    );
    verifySafariBundle(
      join(derived, "Build/Products/Debug/CubbySafariExtension-macOS.appex"),
      true,
    );
    verifySafariBundle(
      join(
        derived,
        "Build/Products/Debug-iphonesimulator/CubbySafariExtension-iOS.appex",
      ),
      false,
    );
    return;
  }

  const host = scope === "host";
  const derived = host ? join(APPLE, "DerivedData-Host") : DERIVED;
  runSyncChecked(
    "xcodebuild",
    [
      "-project",
      PROJECT,
      "-scheme",
      host ? "Cubby-Host-Tests" : "Cubby-iOS-Check",
      "-configuration",
      "Debug",
      "-destination",
      host ? "platform=macOS,arch=arm64" : "generic/platform=iOS Simulator",
      ...appleBuildArguments(APPLE, derived, ci, sourcePackages),
      "-onlyUsePackageVersionsFromResolvedFile",
      // Project-level EXCLUDED_ARCHS does not propagate to SwiftPM targets on a
      // generic simulator build; force arm64-only so SPM packages are not
      // compiled twice (arm64 + x86_64).
      ...(host
        ? []
        : ["ARCHS=arm64", "ONLY_ACTIVE_ARCH=YES", "EXCLUDED_ARCHS=x86_64"]),
      // CI only verifies compilation/tests and never attaches a debugger.
      ...(ci ? ["GCC_GENERATE_DEBUGGING_SYMBOLS=NO"] : []),
      "-showBuildTimingSummary",
      "CODE_SIGNING_ALLOWED=NO",
      // `build-for-testing` also compiles `Cubby-iOS-Tests`; no simulator tests run.
      host ? "test" : "build-for-testing",
    ],
    ROOT,
  );
};

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  runBuildCheck(process.argv[2]);
}
