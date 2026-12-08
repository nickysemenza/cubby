import {
  getWorkerAssetsDir,
  getWorkerBundleDir,
} from "@cloudflare/build-output-utils";
import { execFileSync } from "node:child_process";
import { existsSync, linkSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import path from "node:path";

import { walkFiles } from "cubby/tooling/tree-digest";

import { resolveSentryCliPath } from "./sentry-cli-path.ts";
import { readSourceIdentity } from "./source-identity.ts";

const SENTRY_ORG = "nicky-semenza";
const SENTRY_PROJECT = "cubby";
const SENTRY_REPO = "nickysemenza/cubby";

const webRoot = path.resolve(import.meta.dirname, "../..");
const repoRoot = path.resolve(webRoot, "../..");
const clientMapsDir = path.join(webRoot, ".cloudflare/sourcemaps/client");

function runSentry(sentryBin: string, args: string[], token: string) {
  execFileSync(process.execPath, [sentryBin, ...args], {
    cwd: webRoot,
    stdio: "inherit",
    env: {
      ...process.env,
      SENTRY_AUTH_TOKEN: token,
      SENTRY_ORG,
      SENTRY_PROJECT,
    },
  });
}

function stageClientUploadDir(assetsDir: string, mapsDir: string): string {
  const stageDir = mkdtempSync(
    path.join(webRoot, ".cloudflare/sourcemaps/.stage-"),
  );
  const linkTree = (sourceRoot: string, extension: string) => {
    for (const file of walkFiles(sourceRoot)) {
      if (!file.endsWith(extension)) continue;
      const relative = path.relative(sourceRoot, file);
      const target = path.join(stageDir, relative);
      mkdirSync(path.dirname(target), { recursive: true });
      linkSync(file, target);
    }
  };
  linkTree(assetsDir, ".js");
  linkTree(mapsDir, ".map");
  return stageDir;
}

function main() {
  const token = process.env.SENTRY_AUTH_TOKEN;
  if (!token) {
    console.log(
      "[sentry-upload] SENTRY_AUTH_TOKEN not set; skipping sourcemap upload.",
    );
    return;
  }
  const assetsDir = getWorkerAssetsDir(webRoot);
  const bundleDir = getWorkerBundleDir(webRoot);
  if (!existsSync(clientMapsDir) || !existsSync(bundleDir)) {
    throw new Error(
      `Missing prebuilt Sentry sourcemaps under ${clientMapsDir} or ${bundleDir}`,
    );
  }
  const identity = readSourceIdentity(repoRoot);
  const release = `cubby@${identity.shortCommit}`;
  const orgRelease = `${SENTRY_ORG}/${release}`;
  const sentryBin = resolveSentryCliPath(webRoot);

  runSentry(
    sentryBin,
    ["release", "create", orgRelease, "--project", SENTRY_PROJECT],
    token,
  );

  // Omit `--no-rewrite`: sentry@0.50.0 sets `debugId: ""` on every file when
  // `--no-rewrite` is set, omitting debug IDs from the artifact bundle manifest.
  // Without it, sentry reads and preserves the debug IDs build-cf.ts injected.
  const stageDir = stageClientUploadDir(assetsDir, clientMapsDir);
  try {
    runSentry(
      sentryBin,
      ["sourcemap", "upload", "--release", release, stageDir],
      token,
    );
  } finally {
    rmSync(stageDir, { recursive: true, force: true });
  }

  runSentry(
    sentryBin,
    ["sourcemap", "upload", "--release", release, bundleDir],
    token,
  );

  runSentry(
    sentryBin,
    [
      "release",
      "set-commits",
      orgRelease,
      "--commit",
      `${SENTRY_REPO}@${identity.commit}`,
    ],
    token,
  );

  runSentry(sentryBin, ["release", "finalize", orgRelease], token);
  runSentry(sentryBin, ["release", "deploy", orgRelease, "production"], token);
}

main();
