import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

import {
  readSourceIdentity,
  sourceReleaseVars,
  type SourceIdentity,
} from "./source-identity.ts";

const webRoot = path.resolve(import.meta.dirname, "../..");
const repoRoot = path.resolve(webRoot, "../..");
const secretsFile = ".cloudflare/source-release.json";

/**
 * Deploy `cubby-background` before `cubby`:
 * - On the first split deploy, `cubby-background` exists before `cubby` binds it.
 * - On every subsequent deploy, `cubby` still talks to a compatible background
 *   Worker if the second deploy fails.
 * - Sentry upload runs only after both Workers deploy so a Sentry failure never
 *   leaves `cubby` and `cubby-background` on different versions.
 */
export const PREBUILT_DEPLOY_WORKERS = ["cubby-background", "cubby"] as const;

export type DeployStep =
  | {
      kind: "cf-deploy";
      worker: (typeof PREBUILT_DEPLOY_WORKERS)[number];
      args: string[];
    }
  | {
      kind: "sentry-upload";
      script: string;
    };

export function buildDeployMessage(
  commitSubject: string,
  env: Record<string, string | undefined> = process.env,
): string {
  const runId = env.GITHUB_RUN_ID;
  if (!runId) return commitSubject;
  const serverUrl = env.GITHUB_SERVER_URL ?? "";
  const repository = env.GITHUB_REPOSITORY ?? "";
  return `${commitSubject} | ${serverUrl}/${repository}/actions/runs/${runId}`;
}

export function planPrebuiltDeploy(options: {
  identity: SourceIdentity;
  commitSubject: string;
  env?: Record<string, string | undefined>;
  dryRun?: boolean;
}): DeployStep[] {
  const message = buildDeployMessage(options.commitSubject, options.env);
  const dryRunArgs = options.dryRun ? ["--dry-run"] : [];
  const workerSteps: DeployStep[] = PREBUILT_DEPLOY_WORKERS.map((worker) => ({
    kind: "cf-deploy",
    worker,
    args: [
      "deploy",
      "--prebuilt",
      "--worker",
      worker,
      "--mode",
      "production",
      "--secrets-file",
      secretsFile,
      "--tag",
      options.identity.commit,
      "--message",
      message,
      ...dryRunArgs,
    ],
  }));
  if (options.dryRun) return workerSteps;
  return [
    ...workerSteps,
    {
      kind: "sentry-upload",
      script: "tooling/workerd/upload-sentry-sourcemaps.ts",
    },
  ];
}

function resolveBin(name: string): string {
  const localBin = path.join(webRoot, "node_modules/.bin", name);
  if (existsSync(localBin)) return localBin;
  const rootBin = path.join(repoRoot, "node_modules/.bin", name);
  if (existsSync(rootBin)) return rootBin;
  return name;
}

function readCommitSubject(): string {
  return execFileSync("git", ["show", "-s", "--format=%s", "HEAD"], {
    cwd: repoRoot,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function main() {
  const dryRun = process.argv.includes("--dry-run");
  const identity = readSourceIdentity(repoRoot);
  const commitSubject = readCommitSubject();
  const secretsPath = path.join(webRoot, secretsFile);
  mkdirSync(path.dirname(secretsPath), { recursive: true });
  writeFileSync(
    secretsPath,
    `${JSON.stringify(sourceReleaseVars(identity, "main"))}\n`,
  );
  const cfBin = resolveBin("cf");
  const vpxBin = resolveBin("vpx");
  const steps = planPrebuiltDeploy({
    identity,
    commitSubject,
    env: process.env,
    dryRun,
  });
  for (const step of steps) {
    if (step.kind === "cf-deploy") {
      console.log(`[deploy:prebuilt] deploying ${step.worker}`);
      execFileSync(cfBin, step.args, { cwd: webRoot, stdio: "inherit" });
    } else {
      console.log("[deploy:prebuilt] uploading Sentry sourcemaps");
      execFileSync(vpxBin, [step.script], { cwd: webRoot, stdio: "inherit" });
    }
  }
}

if (
  process.argv[1] &&
  pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url
) {
  main();
}
