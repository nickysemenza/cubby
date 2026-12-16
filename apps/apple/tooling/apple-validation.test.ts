import assert from "node:assert/strict";
import {
  existsSync,
  openSync,
  closeSync,
  symlinkSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "vite-plus/test";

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

test("appleBuildArguments maps local apple sources into shared CAS and caps local jobs", async () => {
  const { appleBuildArguments, parseBuildCheckArgs } =
    await import("./apple-build-check.ts");
  const localArgs = appleBuildArguments(
    "/worktree/apps/apple",
    "/worktree/apps/apple/DerivedData",
    false,
  );
  assert.ok(localArgs.includes("-jobs"));
  assert.ok(localArgs.includes("SWIFT_ENABLE_PROJECT_PREFIX_MAPPING=YES"));
  assert.ok(localArgs.includes("CLANG_ENABLE_PROJECT_PREFIX_MAPPING=YES"));
  assert.ok(
    localArgs.includes(
      "SWIFT_OTHER_PREFIX_MAPPINGS=/worktree/apps/apple/SourcePackages=/^packages /worktree/apps/apple=/^apple",
    ),
  );
  assert.ok(localArgs.includes("COMPILATION_CACHE_LIMIT_SIZE=20G"));

  const ciArgs = appleBuildArguments(
    "/ci/apps/apple",
    "/ci/apps/apple/DerivedData",
    true,
  );
  assert.ok(!ciArgs.includes("-jobs"));
  assert.ok(ciArgs.includes("COMPILATION_CACHE_LIMIT_SIZE=2G"));

  assert.deepEqual(
    parseBuildCheckArgs([
      "host",
      "--only-testing",
      "CubbyKitTests/Foo",
      "--only-testing=CubbyKitTests/Bar",
    ]),
    {
      scope: "host",
      onlyTesting: ["CubbyKitTests/Foo", "CubbyKitTests/Bar"],
    },
  );
  assert.deepEqual(parseBuildCheckArgs(["mac"]), {
    scope: "mac",
    onlyTesting: [],
  });
});

test("acquireAppleBuildLock reclaims stale dead-PID locks and supports re-entrancy", async (t) => {
  const { acquireAppleBuildLock } = await import("./apple-build-check.ts");
  const prevCi = process.env.CI;
  const prevOwner = process.env.CUBBY_XCODE_BUILD_LOCK_OWNER;
  delete process.env.CI;
  delete process.env.CUBBY_XCODE_BUILD_LOCK_OWNER;
  const dir = mkdtempSync(join(tmpdir(), "apple-lock-test-"));
  const lockDir = join(dir, "xcode.lock");
  t.onTestFinished(() => {
    if (prevCi === undefined) delete process.env.CI;
    else process.env.CI = prevCi;
    if (prevOwner === undefined)
      delete process.env.CUBBY_XCODE_BUILD_LOCK_OWNER;
    else process.env.CUBBY_XCODE_BUILD_LOCK_OWNER = prevOwner;
    rmSync(dir, { recursive: true, force: true });
  });

  mkdirSync(lockDir);
  writeFileSync(
    join(lockDir, "owner.json"),
    JSON.stringify({ pid: 2147483647, label: "stale" }),
  );
  const releaseOuter = acquireAppleBuildLock("outer", lockDir);
  assert.ok(existsSync(join(lockDir, "owner.json")));
  const releaseInner = acquireAppleBuildLock("inner", lockDir);
  releaseInner();
  assert.ok(existsSync(lockDir));
  releaseOuter();
  assert.ok(!existsSync(lockDir));
});
