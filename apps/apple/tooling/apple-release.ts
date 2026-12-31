#!/usr/bin/env node
// Validates and plans manual main-only Apple TestFlight releases, guards an
// upload against an out-of-order run, and validates/hashes generated Apple
// inputs for CI and TestFlight. No installed dependencies, so the Linux
// preflight and macOS release jobs run `plan` and `guard` before installing
// dependencies.
//
//   node apps/apple/tooling/apple-release.ts plan               validate & write GITHUB_OUTPUT
//   node apps/apple/tooling/apple-release.ts guard              fail if unsafe or a newer run began
//   node apps/apple/tooling/apple-release.ts hash-generated     verify & hash generated Apple dirs
//   node apps/apple/tooling/apple-release.ts generated-outputs  emit hash and paths for GITHUB_OUTPUT
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";

import {
  APPLE_CLIENT_MINIMUM_VERSION,
  APPLE_MARKETING_VERSION,
} from "cubby/native/client-version";

// Build numbers are this plus the workflow's run_number, shared by both
// platforms. Mac build numbers must keep increasing; the offset sits above the
// latest build App Store Connect listed for either platform (2815.1, from the
// retired `<commit count>.<attempt>` scheme) when this numbering began.
export const BUILD_NUMBER_OFFSET = 10000;
const WORKFLOW_PATH = ".github/workflows/apple-testflight.yaml";
const PAGE = 100;

/** The 4 generated Apple directories uploaded between Linux plan and macOS jobs. */
export const APPLE_GENERATED_DIRS = [
  "apps/apple/Generated",
  "apps/apple/CubbyKit/Sources/CubbyKit/Generated",
  "apps/apple/CubbyKit/Sources/CubbyAPISupport/Generated",
  "apps/apple/CubbyKit/Sources/CubbyAPI/Models",
] as const;

/** CI and TestFlight verify and hash every generated file by path and content. */
export function hashAppleGeneratedArtifacts(cwd: string) {
  const files: string[] = [];
  const walk = (relDir: string) => {
    const absDir = path.join(cwd, relDir);
    if (!existsSync(absDir)) return;
    for (const entry of readdirSync(absDir, { withFileTypes: true })) {
      const rel = `${relDir}/${entry.name}`;
      if (entry.isDirectory()) walk(rel);
      else if (entry.isFile()) files.push(rel);
    }
  };
  for (const dir of APPLE_GENERATED_DIRS) {
    const before = files.length;
    walk(dir);
    if (files.length === before)
      throw new Error(`No generated Apple artifacts found in ${dir}`);
  }
  files.sort();
  const full = createHash("sha256");
  for (const file of files) {
    const data = readFileSync(path.join(cwd, file));
    full.update(file).update("\0").update(data).update("\0");
  }
  return full.digest("hex");
}

export type GitHub = {
  // Resolves to the documented GitHub REST response shape for `route`.
  get: <T>(route: string) => Promise<T>;
};

const versionPattern = /^\d+\.\d+\.\d+$/u;

export function isOlderVersion(version: string, than: string) {
  const left = version.split(".").map(Number);
  const right = than.split(".").map(Number);
  for (let index = 0; index < 3; index += 1)
    if (left[index] !== right[index]) return left[index]! < right[index]!;
  return false;
}

export function validateReleaseVersions(versions: {
  marketingVersion: string;
  minimumVersion: string;
}) {
  for (const [name, value] of Object.entries({
    APPLE_CLIENT_MINIMUM_VERSION: versions.minimumVersion,
    APPLE_MARKETING_VERSION: versions.marketingVersion,
  }))
    if (!versionPattern.test(value))
      throw new Error(
        `${name} must have three numeric components; got ${value}.`,
      );
  if (isOlderVersion(versions.marketingVersion, versions.minimumVersion))
    throw new Error(
      `APPLE_MARKETING_VERSION ${versions.marketingVersion} is older than APPLE_CLIENT_MINIMUM_VERSION ${versions.minimumVersion}; the server would refuse the build's writes.`,
    );
}

export function buildNumberForRun(runNumber: number) {
  if (!Number.isSafeInteger(runNumber) || runNumber <= 0)
    throw new Error(
      `GITHUB_RUN_NUMBER must be a positive integer; got ${runNumber}.`,
    );
  return BUILD_NUMBER_OFFSET + runNumber;
}

export function refuseUnsafeRun(run: {
  event: string;
  ref: string;
  runAttempt: number;
}) {
  if (run.event !== "workflow_dispatch")
    throw new Error(
      `Apple releases run only from manual workflow_dispatch; this run was triggered by ${run.event}.`,
    );
  if (run.ref !== "refs/heads/main")
    throw new Error(
      `Apple releases run only from main; this run is on ${run.ref}.`,
    );
  // A rerun keeps its run_number, which a newer run may already have exceeded.
  if (run.runAttempt !== 1)
    throw new Error(
      `Rerun attempt ${run.runAttempt} refused; dispatch a fresh run of current main instead.`,
    );
}

async function* paged<T>(github: GitHub, route: string, key: string) {
  for (let page = 1; ; page += 1) {
    const body = await github.get<Partial<Record<string, T[]>>>(
      `${route}per_page=${PAGE}&page=${page}`,
    );
    const items = body[key] ?? [];
    yield* items;
    if (items.length < PAGE) return;
  }
}

/**
 * The run_number of a newer main run of this workflow that has begun, else
 * null. Runs waiting on the concurrency group or a runner have not begun; a
 * run cancelled while pending finishes with no jobs.
 */
export async function newerRunThatBegan(
  github: GitHub,
  workflowId: number,
  runNumber: number,
): Promise<number | null> {
  type Run = { id: number; run_number: number; status: string };
  for await (const run of paged<Run>(
    github,
    `/actions/workflows/${workflowId}/runs?branch=main&`,
    "workflow_runs",
  )) {
    // Runs are listed newest first.
    if (run.run_number <= runNumber) return null;
    if (["requested", "queued", "pending"].includes(run.status)) continue;
    const jobs = await github.get<{ total_count: number }>(
      `/actions/runs/${run.id}/jobs?filter=all&per_page=1`,
    );
    if (jobs.total_count > 0) return run.run_number;
  }
  return null;
}

const restGitHub = (repository: string, token: string): GitHub => ({
  get: async (route) => {
    const url = `https://api.github.com/repos/${repository}${route}`;
    const response = await fetch(url, {
      headers: {
        accept: "application/vnd.github+json",
        authorization: `Bearer ${token}`,
        "x-github-api-version": "2022-11-28",
      },
    });
    if (!response.ok)
      throw new Error(
        `GET ${url}: ${response.status} ${await response.text()}`,
      );
    return JSON.parse(await response.text());
  },
});

const required = (name: string) => {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is required.`);
  return value;
};

async function main(command: string | undefined) {
  if (command === "generated-outputs") {
    console.log(`hash=${hashAppleGeneratedArtifacts(process.cwd())}`);
    console.log(["paths<<EOF", ...APPLE_GENERATED_DIRS, "EOF"].join("\n"));
    return;
  }
  if (command === "hash-generated") {
    console.log(hashAppleGeneratedArtifacts(process.cwd()));
    return;
  }
  if (command !== "plan" && command !== "guard")
    throw new Error(
      "usage: node apps/apple/tooling/apple-release.ts plan|guard|hash-generated|generated-outputs",
    );

  const local = process.env.GITHUB_ACTIONS !== "true";
  if (local && command === "guard")
    throw new Error("TestFlight uploads require GitHub Actions.");
  let build = "";
  if (!local) {
    refuseUnsafeRun({
      event: required("GITHUB_EVENT_NAME"),
      ref: required("GITHUB_REF"),
      runAttempt: Number(required("GITHUB_RUN_ATTEMPT")),
    });
    const runNumber = Number(required("GITHUB_RUN_NUMBER"));
    const buildNumber = buildNumberForRun(runNumber);
    build = String(buildNumber);
    const github = restGitHub(
      required("GITHUB_REPOSITORY"),
      process.env.GITHUB_TOKEN || required("GH_TOKEN"),
    );
    const workflow = await github.get<{ id: number }>(
      `/actions/workflows/${path.basename(WORKFLOW_PATH)}`,
    );
    const newer = await newerRunThatBegan(github, workflow.id, runNumber);
    if (newer !== null)
      throw new Error(
        `Run ${newer} already began, so build ${buildNumber} may be stale; dispatch a fresh run of current main.`,
      );
  }
  if (command === "guard") return;

  validateReleaseVersions({
    marketingVersion: APPLE_MARKETING_VERSION,
    minimumVersion: APPLE_CLIENT_MINIMUM_VERSION,
  });
  const cwd = process.cwd();
  const sha = execFileSync("git", ["-C", cwd, "rev-parse", "HEAD"], {
    encoding: "utf8",
  }).trim();
  const outputs = {
    sha,
    version: APPLE_MARKETING_VERSION,
    build,
  };
  console.log(JSON.stringify(outputs, null, 2));
  if (process.env.GITHUB_OUTPUT)
    appendFileSync(
      process.env.GITHUB_OUTPUT,
      Object.entries(outputs)
        .map(([key, value]) => `${key}=${value}\n`)
        .join(""),
    );
}

if (import.meta.main) {
  try {
    await main(process.argv[2]);
  } catch (error) {
    console.error(
      `::error::${error instanceof Error ? error.message : String(error)}`,
    );
    process.exit(1);
  }
}
