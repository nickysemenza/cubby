import assert from "node:assert/strict";
import { describe, test } from "vite-plus/test";

import {
  PREBUILT_DEPLOY_WORKERS,
  buildDeployMessage,
  planPrebuiltDeploy,
} from "./deploy-prebuilt.ts";

describe("planPrebuiltDeploy", () => {
  const identity = {
    commit: "0123456789abcdef0123456789abcdef01234567",
    shortCommit: "0123456",
    branch: "main",
    date: "2026-04-01T00:00:00Z",
  };

  test("deploys cubby-background before cubby and uploads Sentry sourcemaps last", () => {
    assert.deepEqual(PREBUILT_DEPLOY_WORKERS, ["cubby-background", "cubby"]);
    const steps = planPrebuiltDeploy({
      identity,
      commitSubject: "Split background worker",
      env: {
        GITHUB_RUN_ID: "42",
        GITHUB_SERVER_URL: "https://github.com",
        GITHUB_REPOSITORY: "nickysemenza/cubby",
      },
    });
    assert.equal(steps.length, 3);
    assert.deepEqual(steps[0], {
      kind: "cf-deploy",
      worker: "cubby-background",
      args: [
        "deploy",
        "--prebuilt",
        "--worker",
        "cubby-background",
        "--mode",
        "production",
        "--secrets-file",
        ".cloudflare/source-release.json",
        "--tag",
        identity.commit,
        "--message",
        "Split background worker | https://github.com/nickysemenza/cubby/actions/runs/42",
      ],
    });
    assert.deepEqual(steps[1], {
      kind: "cf-deploy",
      worker: "cubby",
      args: [
        "deploy",
        "--prebuilt",
        "--worker",
        "cubby",
        "--mode",
        "production",
        "--secrets-file",
        ".cloudflare/source-release.json",
        "--tag",
        identity.commit,
        "--message",
        "Split background worker | https://github.com/nickysemenza/cubby/actions/runs/42",
      ],
    });
    assert.deepEqual(steps[2], {
      kind: "sentry-upload",
      script: "tooling/workerd/upload-sentry-sourcemaps.ts",
    });
  });

  test("passes --dry-run to both Worker deploys and skips Sentry upload", () => {
    const steps = planPrebuiltDeploy({
      identity,
      commitSubject: "Dry run check",
      env: {},
      dryRun: true,
    });
    assert.equal(steps.length, 2);
    assert.equal(steps[0]?.kind, "cf-deploy");
    assert.equal(steps[1]?.kind, "cf-deploy");
    assert.ok(steps[0]?.args.includes("--dry-run"));
    assert.ok(steps[1]?.args.includes("--dry-run"));
    assert.equal(buildDeployMessage("Dry run check", {}), "Dry run check");
  });
});
