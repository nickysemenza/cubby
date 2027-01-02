import assert from "node:assert/strict";
import { describe, test } from "vite-plus/test";

import { buildDeployMessage, planPrebuiltDeploy } from "./deploy-prebuilt.ts";

describe("planPrebuiltDeploy", () => {
  const identity = {
    commit: "0123456789abcdef0123456789abcdef01234567",
    shortCommit: "0123456",
    branch: "main",
    date: "2026-04-01T00:00:00Z",
  };

  test("passes --dry-run to the Worker deploy and skips Sentry upload", () => {
    const steps = planPrebuiltDeploy({
      identity,
      commitSubject: "Dry run check",
      env: {},
      dryRun: true,
    });
    assert.equal(steps.length, 1);
    assert.equal(steps[0]?.kind, "cf-deploy");
    assert.equal(steps[0]?.worker, "cubby");
    assert.ok(steps[0]?.args.includes("--dry-run"));
    assert.equal(buildDeployMessage("Dry run check", {}), "Dry run check");
    assert.equal(
      buildDeployMessage("Ship change", {
        GITHUB_RUN_ID: "42",
        GITHUB_SERVER_URL: "https://github.com",
        GITHUB_REPOSITORY: "nickysemenza/cubby",
      }),
      "Ship change | https://github.com/nickysemenza/cubby/actions/runs/42",
    );
  });
});
