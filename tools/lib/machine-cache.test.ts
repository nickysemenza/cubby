import assert from "node:assert/strict";
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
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
import {
  listStaleCacheEntries,
  pruneCacheEntries,
  stageCacheEntry,
  touchCacheEntry,
} from "./machine-cache.ts";

test("listStaleCacheEntries filters, sorts newest-first, and respects keepEntryName and maxEntries", (t) => {
  const root = mkdtempSync(join(tmpdir(), "cubby-machine-cache-"));
  t.onTestFinished(() =>
    rmSync(root, { recursive: true, force: true, maxRetries: 5 }),
  );
  const pattern = /^[a-f0-9]{4}$/;
  const makeDir = (name: string, mtimeSec: number) => {
    const dir = join(root, name);
    mkdirSync(dir);
    utimesSync(dir, mtimeSec, mtimeSec);
    return dir;
  };
  makeDir("aaaa", 10);
  makeDir("bbbb", 30);
  makeDir("cccc", 20);
  makeDir("dddd", 5); // kept slot
  makeDir("keep", 1); // does not match pattern
  writeFileSync(join(root, "eeee"), "not-a-dir");

  const stale = listStaleCacheEntries(root, "dddd", pattern, 2);
  assert.deepEqual(
    stale.map((entry) => entry.name),
    ["cccc", "aaaa"],
  );
  assert.deepEqual(listStaleCacheEntries(root, "dddd", pattern, 10), []);
  assert.deepEqual(
    listStaleCacheEntries(root, "dddd", pattern, 0).map((e) => e.name),
    ["bbbb", "cccc", "aaaa"],
  );
});

test("touchCacheEntry updates mtime and ignores missing directories", (t) => {
  const root = mkdtempSync(join(tmpdir(), "cubby-machine-cache-touch-"));
  t.onTestFinished(() =>
    rmSync(root, { recursive: true, force: true, maxRetries: 5 }),
  );
  const dir = join(root, "entry");
  mkdirSync(dir);
  utimesSync(dir, 1, 1);
  touchCacheEntry(dir);
  assert.ok(statSync(dir).mtimeMs > 10_000);
  assert.doesNotThrow(() => touchCacheEntry(join(root, "missing")));
});

test("stageCacheEntry atomically publishes valid output and always removes staging dirs", (t) => {
  const root = mkdtempSync(join(tmpdir(), "cubby-machine-cache-stage-"));
  t.onTestFinished(() =>
    rmSync(root, { recursive: true, force: true, maxRetries: 5 }),
  );
  const errors: unknown[] = [];

  assert.equal(
    stageCacheEntry(root, "abcd", {
      stage: (stageDir) => {
        writeFileSync(join(stageDir, "value.txt"), "v1");
        return true;
      },
      onError: (err) => errors.push(err),
    }),
    true,
  );
  assert.equal(readFileSync(join(root, "abcd/value.txt"), "utf8"), "v1");
  assert.equal(errors.length, 0);

  // Returning false skips publishing and leaves the existing entry intact.
  assert.equal(
    stageCacheEntry(root, "abcd", {
      stage: (stageDir) => {
        writeFileSync(join(stageDir, "value.txt"), "bad");
        return false;
      },
      onError: (err) => errors.push(err),
    }),
    false,
  );
  assert.equal(readFileSync(join(root, "abcd/value.txt"), "utf8"), "v1");

  // Throwing invokes onError and cleans up the staging directory.
  assert.equal(
    stageCacheEntry(root, "abcd", {
      stage: () => {
        throw new Error("boom");
      },
      onError: (err) => errors.push(err),
    }),
    false,
  );
  assert.equal(errors.length, 1);
  assert.equal(readFileSync(join(root, "abcd/value.txt"), "utf8"), "v1");
  assert.deepEqual(
    readdirSync(root).filter((name) => name.startsWith(".tmp-")),
    [],
  );
});

test("pruneCacheEntries removes only stale matching entries", (t) => {
  const root = mkdtempSync(join(tmpdir(), "cubby-machine-cache-prune-"));
  t.onTestFinished(() =>
    rmSync(root, { recursive: true, force: true, maxRetries: 5 }),
  );
  for (const [name, mtime] of [
    ["1111", 1],
    ["2222", 2],
    ["3333", 3],
    ["other", 1],
  ] as const) {
    const dir = join(root, name);
    mkdirSync(dir);
    utimesSync(dir, mtime, mtime);
  }
  pruneCacheEntries(root, "3333", /^[a-f0-9]{4}$/, 2);
  assert.equal(existsSync(join(root, "1111")), false);
  assert.equal(existsSync(join(root, "2222")), true);
  assert.equal(existsSync(join(root, "3333")), true);
  assert.equal(existsSync(join(root, "other")), true);
});
