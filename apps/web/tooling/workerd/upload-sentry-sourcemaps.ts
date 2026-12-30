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
/** Server modules as injected; the deployed ones carry no snippet. */
const serverOriginalsDir = path.join(webRoot, ".cloudflare/sourcemaps/server");

function runSentry(sentryBin: string, args: string[]) {
  execFileSync(process.execPath, [sentryBin, ...args], {
    cwd: webRoot,
    stdio: "inherit",
    env: {
      ...process.env,
      SENTRY_ORG,
      SENTRY_PROJECT,
    },
  });
}

/** Upload scripts and maps that live apart as one directory. */
function uploadSourcemaps(
  sentryBin: string,
  release: string,
  scriptsDir: string,
  mapsDir: string,
) {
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
  try {
    linkTree(scriptsDir, ".js");
    linkTree(mapsDir, ".map");
    // Omit `--no-rewrite`: sentry@0.50.0 sets `debugId: ""` on every file when
    // `--no-rewrite` is set, omitting debug IDs from the artifact bundle manifest.
    // Without it, sentry reads and preserves the debug IDs build-cf.ts injected.
    runSentry(sentryBin, [
      "sourcemap",
      "upload",
      "--release",
      release,
      stageDir,
    ]);
  } finally {
    rmSync(stageDir, { recursive: true, force: true });
  }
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
  for (const directory of [clientMapsDir, serverOriginalsDir, bundleDir])
    if (!existsSync(directory))
      throw new Error(`Missing prebuilt Sentry sourcemaps under ${directory}`);
  const identity = readSourceIdentity(repoRoot);
  const release = `cubby@${identity.shortCommit}`;
  const orgRelease = `${SENTRY_ORG}/${release}`;
  const sentryBin = resolveSentryCliPath(webRoot);

  runSentry(sentryBin, [
    "release",
    "create",
    orgRelease,
    "--project",
    SENTRY_PROJECT,
  ]);

  uploadSourcemaps(sentryBin, release, assetsDir, clientMapsDir);
  uploadSourcemaps(sentryBin, release, serverOriginalsDir, bundleDir);

  runSentry(sentryBin, [
    "release",
    "set-commits",
    orgRelease,
    "--commit",
    `${SENTRY_REPO}@${identity.commit}`,
  ]);

  runSentry(sentryBin, ["release", "finalize", orgRelease]);
  runSentry(sentryBin, ["release", "deploy", orgRelease, "production"]);
}

main();
