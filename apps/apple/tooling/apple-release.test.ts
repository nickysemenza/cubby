import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "vite-plus/test";

import {
  APPLE_GENERATED_DIRS,
  BUILD_NUMBER_OFFSET,
  buildNumberForRun,
  hashAppleGeneratedArtifacts,
  isOlderVersion,
  newerRunThatBegan,
  refuseUnsafeRun,
  validateReleaseVersions,
  type GitHub,
} from "./apple-release.ts";

const WORKFLOW_ID = 4242;

// Synthetic GitHub REST API: a path → JSON map. Any unmapped path fails
// like a permission error would.
type Json = string | number | boolean | null | Json[] | { [key: string]: Json };
const fakeGitHub = (routes: Record<string, Json>): GitHub => ({
  get: async <T>(route: string) => {
    const body = routes[route];
    if (body === undefined) throw new Error(`GET ${route}: 403 forbidden`);
    return body as T;
  },
});

test("release tooling loads with native Node TypeScript before dependency installation", () => {
  const root = mkdtempSync(
    path.join(tmpdir(), "cubby-release-no-dependencies-"),
  );
  const repository = new URL("../../../", import.meta.url);
  try {
    for (const file of [
      "package.json",
      "apps/apple/tooling/apple-release.ts",
      "packages/schemas/src/values/apple-client-version.ts",
    ]) {
      const target = path.join(root, file);
      mkdirSync(path.dirname(target), { recursive: true });
      copyFileSync(new URL(file, repository), target);
    }
    assert.doesNotThrow(() =>
      execFileSync(
        process.execPath,
        [
          "--input-type=module",
          "--eval",
          "await import('./apps/apple/tooling/apple-release.ts')",
        ],
        { cwd: root, stdio: "pipe" },
      ),
    );
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  }
});

test("only a manual main-branch first attempt may plan or publish", () => {
  assert.throws(
    () =>
      refuseUnsafeRun({
        event: "schedule",
        ref: "refs/heads/main",
        runAttempt: 1,
      }),
    /workflow_dispatch/u,
  );
  assert.throws(
    () =>
      refuseUnsafeRun({
        event: "push",
        ref: "refs/heads/main",
        runAttempt: 1,
      }),
    /workflow_dispatch/u,
  );
  assert.throws(
    () =>
      refuseUnsafeRun({
        event: "workflow_dispatch",
        ref: "refs/heads/feature",
        runAttempt: 1,
      }),
    /only from main/u,
  );
  assert.throws(
    () =>
      refuseUnsafeRun({
        event: "workflow_dispatch",
        ref: "refs/heads/main",
        runAttempt: 2,
      }),
    /fresh/u,
  );
  refuseUnsafeRun({
    event: "workflow_dispatch",
    ref: "refs/heads/main",
    runAttempt: 1,
  });
});

test("monotonic build numbers add the offset to positive run numbers", () => {
  assert.equal(buildNumberForRun(1), BUILD_NUMBER_OFFSET + 1);
  assert.equal(buildNumberForRun(355), BUILD_NUMBER_OFFSET + 355);
  for (const invalid of [0, -1, 1.5, Number.NaN]) {
    assert.throws(() => buildNumberForRun(invalid), /positive integer/u);
  }
});

test("compares versions numerically, not as strings", () => {
  assert.equal(isOlderVersion("2.9.0", "2.70.0"), true);
  assert.equal(isOlderVersion("2.70.0", "2.70.0"), false);
  assert.equal(isOlderVersion("3.0.0", "2.70.1"), false);
});

test("validates release versions and refuses marketing versions older than the minimum", () => {
  validateReleaseVersions({
    marketingVersion: "2.72.0",
    minimumVersion: "2.72.0",
  });
  validateReleaseVersions({
    marketingVersion: "2.73.0",
    minimumVersion: "2.72.0",
  });
  assert.throws(
    () =>
      validateReleaseVersions({
        marketingVersion: "2.71.0",
        minimumVersion: "2.72.0",
      }),
    /older than APPLE_CLIENT_MINIMUM_VERSION/u,
  );
  assert.throws(
    () =>
      validateReleaseVersions({
        marketingVersion: "2.72",
        minimumVersion: "2.72.0",
      }),
    /three numeric components/u,
  );
  assert.throws(
    () =>
      validateReleaseVersions({
        marketingVersion: "2.72.0",
        minimumVersion: "2.72.0-beta",
      }),
    /three numeric components/u,
  );
});

test("a higher-numbered run that began blocks an older publisher; pending ones do not", async () => {
  const runsPage = `/actions/workflows/${WORKFLOW_ID}/runs?branch=main&per_page=100&page=1`;
  const runs = (...list: Json[]) => ({ workflow_runs: list });
  const jobs = (id: number, count: number) => ({
    [`/actions/runs/${id}/jobs?filter=all&per_page=1`]: { total_count: count },
  });
  const ours = { id: 20, run_number: 20, status: "in_progress" };

  const pendingOnly = fakeGitHub({
    [runsPage]: runs(
      { id: 22, run_number: 22, status: "pending" },
      { id: 21, run_number: 21, status: "queued" },
      ours,
    ),
  });
  assert.equal(await newerRunThatBegan(pendingOnly, WORKFLOW_ID, 20), null);

  // Cancelled while pending under the concurrency group: it never had jobs.
  const replacedWhilePending = fakeGitHub({
    [runsPage]: runs({ id: 21, run_number: 21, status: "completed" }, ours),
    ...jobs(21, 0),
  });
  assert.equal(
    await newerRunThatBegan(replacedWhilePending, WORKFLOW_ID, 20),
    null,
  );

  // A newer run that started jobs spent its build number even if it finished early.
  const newerStarted = fakeGitHub({
    [runsPage]: runs({ id: 21, run_number: 21, status: "completed" }, ours),
    ...jobs(21, 1),
  });
  assert.equal(await newerRunThatBegan(newerStarted, WORKFLOW_ID, 20), 21);
});

test("hashAppleGeneratedArtifacts hashes generated directories deterministically", () => {
  const root = mkdtempSync(path.join(tmpdir(), "cubby-apple-gen-hash-"));
  try {
    assert.throws(() => hashAppleGeneratedArtifacts(root), /No generated/u);
    for (const dir of APPLE_GENERATED_DIRS.slice(0, 3)) {
      mkdirSync(path.join(root, dir), { recursive: true });
      writeFileSync(path.join(root, dir, "a.swift"), "let a = 1\n");
    }
    assert.throws(() => hashAppleGeneratedArtifacts(root), /Models/u);
    const dirB = path.join(root, APPLE_GENERATED_DIRS[3], "Nested");
    mkdirSync(dirB, { recursive: true });
    assert.throws(() => hashAppleGeneratedArtifacts(root), /Models/u);
    writeFileSync(path.join(dirB, "b.swift"), "let b = 2\n");
    const first = hashAppleGeneratedArtifacts(root);
    assert.match(first, /^[0-9a-f]{64}$/u);
    assert.equal(hashAppleGeneratedArtifacts(root), first);

    writeFileSync(path.join(dirB, "b.swift"), "let b = 3\n");
    assert.notEqual(hashAppleGeneratedArtifacts(root), first);

    const resource = path.join(
      root,
      APPLE_GENERATED_DIRS[1],
      "entity-manifest.json",
    );
    writeFileSync(resource, "{}");
    const withResource = hashAppleGeneratedArtifacts(root);
    writeFileSync(resource, "[]");
    assert.notEqual(hashAppleGeneratedArtifacts(root), withResource);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
