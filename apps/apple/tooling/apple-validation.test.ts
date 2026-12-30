import assert from "node:assert/strict";
import {
  existsSync,
  openSync,
  closeSync,
  symlinkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "vite-plus/test";
import { prepareAppleFfiWithCache } from "cubby/tooling/apple-ffi";
import { lockedAppleCommand } from "./apple-build-check.ts";
import { appleFfiCheckEnv } from "./apple-validation.ts";

// Cleanup must be preview-only by default and never traverse outside a checkout
// or remove files that an active build has open.
test("Apple cleanup previews, preserves open build files, and refuses redirected roots", async (t) => {
  if (process.platform !== "darwin")
    return t.skip("Apple cleanup uses macOS lsof");
  const { cleanApple } = await import("./apple.ts");
  const root = mkdtempSync(join(tmpdir(), "apple-clean-"));
  t.onTestFinished(() =>
    rmSync(root, { recursive: true, force: true, maxRetries: 5 }),
  );
  const derived = join(root, "apps/apple/DerivedData");
  mkdirSync(derived, { recursive: true });
  const output = join(derived, "synthetic-output");
  writeFileSync(output, "synthetic build output");
  const source = join(root, "apps/apple/source.swift");
  writeFileSync(source, "// synthetic source");
  cleanApple(root, false);
  assert.ok(existsSync(output));
  const fd = openSync(output, "r");
  try {
    assert.throws(() => cleanApple(root, true), /open files/);
    assert.ok(existsSync(output));
  } finally {
    closeSync(fd);
  }
  cleanApple(root, true);
  assert.ok(!existsSync(derived));
  assert.ok(existsSync(source));
  const outside = join(root, "outside");
  mkdirSync(outside);
  writeFileSync(join(outside, "keep"), "synthetic unrelated file");
  symlinkSync(outside, derived);
  assert.throws(() => cleanApple(root, true), /symlink/);
  assert.ok(existsSync(join(outside, "keep")));
});

test("Apple FFI host checks default to mac/ci and swift builds serialize locally via lockf", () => {
  assert.equal(appleFfiCheckEnv("all", {}), undefined);
  assert.equal(appleFfiCheckEnv("app", {}), undefined);
  assert.deepEqual(appleFfiCheckEnv("host", {}), {
    CUBBY_FFI_TARGETS: "mac",
    CUBBY_FFI_PROFILE: "ci",
  });
  assert.deepEqual(
    appleFfiCheckEnv("host", {
      CUBBY_FFI_TARGETS: "sim,mac",
      CUBBY_FFI_PROFILE: "release",
    }),
    {
      CUBBY_FFI_TARGETS: "sim,mac",
      CUBBY_FFI_PROFILE: "release",
    },
  );
  assert.deepEqual(lockedAppleCommand("swift", ["test"], true), [
    "swift",
    ["test"],
  ]);
  if (process.platform === "darwin") {
    assert.deepEqual(lockedAppleCommand("swift", ["test"], false), [
      "/usr/bin/lockf",
      ["-k", "/tmp/cubby-xcode-build.lock", "swift", "test"],
    ]);
  }
});

test("Apple FFI machine cache restores xcframework + shim across checkouts, preserves shim mtime, bypasses in CI, and prunes", (t) => {
  const root = mkdtempSync(join(tmpdir(), "cubby-apple-ffi-cache-"));
  t.onTestFinished(() =>
    rmSync(root, { recursive: true, force: true, maxRetries: 5 }),
  );
  const cacheRoot = join(root, "cache");
  const checkoutA = join(root, "checkout-a");
  const checkoutB = join(root, "checkout-b");
  const targets = "mac";

  let buildCalls = 0;
  const fakeBuild = (checkout: string, shimText: string, libText: string) => {
    return () => {
      buildCalls += 1;
      const fw = join(
        checkout,
        "apps/apple/CubbyKit/Frameworks/CubbyFFI.xcframework",
      );
      const shim = join(
        checkout,
        "apps/apple/CubbyKit/Sources/CubbyFFI/cubby_ffi.swift",
      );
      const headers = join(fw, "macos-arm64/Headers");
      mkdirSync(headers, { recursive: true });
      writeFileSync(
        join(fw, "Info.plist"),
        '<plist version="1.0"><dict/></plist>',
      );
      writeFileSync(
        join(headers, "module.modulemap"),
        'module CubbyFFI { header "cubby_ffi.h" export * }',
      );
      writeFileSync(join(headers, "cubby_ffi.h"), "void cubby_fixture(void);");
      mkdirSync(join(checkout, "apps/apple/CubbyKit/Sources/CubbyFFI"), {
        recursive: true,
      });
      writeFileSync(join(fw, "macos-arm64/libcubby_ffi.a"), libText);
      writeFileSync(shim, shimText);
    };
  };

  assert.equal(
    prepareAppleFfiWithCache(undefined, {
      root: checkoutA,
      cacheRoot,
      targets,
      env: {},
      key: "a".repeat(64),
      maxEntries: 2,
      build: fakeBuild(checkoutA, "// shim v1", "lib-v1"),
    }),
    "built",
  );
  assert.equal(buildCalls, 1);

  // Second call in checkout A is a current no-op.
  assert.equal(
    prepareAppleFfiWithCache(undefined, {
      root: checkoutA,
      cacheRoot,
      targets,
      env: {},
      key: "a".repeat(64),
      maxEntries: 2,
      build: fakeBuild(checkoutA, "unused", "unused"),
    }),
    "current",
  );
  assert.equal(buildCalls, 1);

  // Pre-seed identical shim bytes in checkout B with an older mtime and confirm restore preserves mtime.
  const shimB = join(
    checkoutB,
    "apps/apple/CubbyKit/Sources/CubbyFFI/cubby_ffi.swift",
  );
  mkdirSync(join(checkoutB, "apps/apple/CubbyKit/Sources/CubbyFFI"), {
    recursive: true,
  });
  writeFileSync(shimB, "// shim v1");
  utimesSync(shimB, 1_700_000_000, 1_700_000_000);
  const beforeMtime = statSync(shimB).mtimeMs;

  assert.equal(
    prepareAppleFfiWithCache(undefined, {
      root: checkoutB,
      cacheRoot,
      targets,
      env: {},
      key: "a".repeat(64),
      maxEntries: 2,
      build: fakeBuild(checkoutB, "should-not-run", "should-not-run"),
    }),
    "restored",
  );
  assert.equal(buildCalls, 1);
  assert.equal(statSync(shimB).mtimeMs, beforeMtime);
  assert.equal(
    readFileSync(
      join(
        checkoutB,
        "apps/apple/CubbyKit/Frameworks/CubbyFFI.xcframework/macos-arm64/libcubby_ffi.a",
      ),
      "utf8",
    ),
    "lib-v1",
  );

  // Explicit --build and CI bypass cache.
  assert.equal(
    prepareAppleFfiWithCache("--build", {
      root: checkoutB,
      cacheRoot,
      targets,
      env: {},
      key: "a".repeat(64),
      build: fakeBuild(checkoutB, "// shim forced", "lib-forced"),
    }),
    "bypassed",
  );
  assert.equal(
    prepareAppleFfiWithCache(undefined, {
      root: checkoutB,
      cacheRoot,
      targets,
      env: { CI: "true" },
      key: "b".repeat(64),
      build: fakeBuild(checkoutB, "// shim ci", "lib-ci"),
    }),
    "bypassed",
  );
  assert.equal(buildCalls, 3);

  // Adding two more cached keys prunes oldest down to maxEntries=2.
  const entryA = join(cacheRoot, "a".repeat(32));
  utimesSync(entryA, 1, 1);
  for (const ch of ["c", "d"]) {
    assert.equal(
      prepareAppleFfiWithCache(undefined, {
        root: checkoutB,
        cacheRoot,
        targets,
        env: {},
        key: ch.repeat(64),
        maxEntries: 2,
        build: fakeBuild(checkoutB, `// shim ${ch}`, `lib-${ch}`),
      }),
      "built",
    );
  }
  const dirs = readdirSync(cacheRoot).filter(
    (name) => !name.startsWith(".") && !name.endsWith(".lock"),
  );
  assert.equal(dirs.length, 2);
  assert.equal(existsSync(entryA), false);

  const entryD = join(cacheRoot, "d".repeat(32));
  const checkoutFramework = join(
    checkoutB,
    "apps/apple/CubbyKit/Frameworks/CubbyFFI.xcframework",
  );
  const header = "macos-arm64/Headers/cubby_ffi.h";
  const options = {
    root: checkoutB,
    cacheRoot,
    targets,
    env: {},
    key: "d".repeat(64),
    maxEntries: 2,
    build: fakeBuild(checkoutB, "// rebuilt", "lib-rebuilt"),
  };

  // A matching marker cannot make an incomplete local output current.
  rmSync(join(checkoutFramework, header));
  assert.equal(prepareAppleFfiWithCache(undefined, options), "restored");
  assert.equal(buildCalls, 5);
  assert.ok(existsSync(join(checkoutFramework, header)));

  // When both copies are incomplete the same key rebuilds and republishes.
  rmSync(join(checkoutFramework, header));
  rmSync(join(entryD, "CubbyFFI.xcframework", header));
  assert.equal(prepareAppleFfiWithCache(undefined, options), "built");
  assert.equal(buildCalls, 6);
  assert.ok(existsSync(join(entryD, "CubbyFFI.xcframework", header)));

  // The cache directory uses the prefix, but validation compares the full key.
  const collidingPrefix = { ...options, key: "d".repeat(32) + "e".repeat(32) };
  assert.equal(prepareAppleFfiWithCache(undefined, collidingPrefix), "built");
  assert.equal(buildCalls, 7);
  assert.equal(prepareAppleFfiWithCache(undefined, collidingPrefix), "current");
  assert.equal(buildCalls, 7);
});
