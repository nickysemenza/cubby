import { test as base, expect } from "@playwright/test";
import { disableBrowserSentry } from "./browser-bootstrap";
import { deferredImport } from "./deferred-import";
import { closeFixtureDb, openFixtureDb } from "../fixtures/core";

import { retryStaleKeepAlive } from "#web/tooling/e2e/stale-keep-alive.ts";
import {
  WORKERD_EXPLORER_ANNOTATION,
  WORKERD_LOGS_ATTACHMENT,
} from "#web/tooling/e2e/e2e-workerd-logs.ts";
import type { WorkerdProfile } from "#web/tooling/workerd/workerd-harness.ts";
import type { E2EWorkerRuntime } from "./e2e-worker-runtime";

const workerRuntime = await deferredImport(
  () => import("./e2e-worker-runtime"),
);
const globalSetup = await deferredImport(() => import("./e2e-global-setup"));
const derivedRefresh = await deferredImport(() => import("./derived-refresh"));

type TestFixtures = {
  e2eFailureDiagnostics: void;
  e2eDerivedRefresh: void;
  /** `false` starts the test's browser signed out of the worker's account. */
  signedIn: boolean;
};
type WorkerFixtures = {
  e2eWorkerBuild: void;
  e2eRuntime: E2EWorkerRuntime;
  /** Which queues and peers the Worker runs (`WORKERD_PROFILES`). */
  workerdProfile: WorkerdProfile;
  objectStoragePublicUrl: string | undefined;
};

/** `CUBBY_E2E_VIDEO=1` records every test in the run; specs pace demos on it. */
const recordingVideo = process.env.CUBBY_E2E_VIDEO === "1";

const test = base.extend<TestFixtures, WorkerFixtures>({
  // The page fixture owns opt-in MP4 capture; do not also record built-in WebM.
  video: ["off", { scope: "worker" }],
  viewport: async ({ viewport }, provide) => {
    await provide(recordingVideo ? { width: 1920, height: 1080 } : viewport);
  },
  workerdProfile: ["offline", { scope: "worker", option: true }],
  objectStoragePublicUrl: [undefined, { scope: "worker", option: true }],
  // Runs only once a worker has a selected test; a cold build outlasts the
  // runtime's start budget.
  e2eWorkerBuild: [
    // eslint-disable-next-line no-empty-pattern
    async ({}, provide) => {
      const { buildWorkerForRun } = await globalSetup();
      await buildWorkerForRun();
      await provide();
    },
    { scope: "worker", timeout: 600_000 },
  ],
  e2eRuntime: [
    async (
      { e2eWorkerBuild: _built, workerdProfile, objectStoragePublicUrl },
      provide,
      workerInfo,
    ) => {
      const { createE2EWorkerRuntime } = await workerRuntime();
      const runtime = await createE2EWorkerRuntime({
        authenticated: true,
        parallelIndex: workerInfo.parallelIndex,
        profile: workerdProfile,
        objectStorage: { publicUrl: objectStoragePublicUrl },
      });
      try {
        await openFixtureDb();
        await provide(runtime);
      } finally {
        try {
          await closeFixtureDb();
        } finally {
          await runtime.close();
        }
      }
    },
    { auto: true, scope: "worker", timeout: 120_000 },
  ],
  baseURL: async ({ e2eRuntime }, provide) => {
    await provide(e2eRuntime.baseURL);
  },
  signedIn: [true, { option: true }],
  storageState: async ({ e2eRuntime, signedIn }, provide) => {
    await provide(
      signedIn ? e2eRuntime.storageState : { cookies: [], origins: [] },
    );
  },
  context: async ({ context }, provide) => {
    // Routing even one URL disables Chromium's HTTP cache for this context.
    // That made every full-page navigation refetch hundreds of immutable JS
    // assets. Set the test-only flag before app scripts run instead.
    await context.addInitScript(disableBrowserSentry);
    // `page.request` is this context's request client.
    retryStaleKeepAlive(context.request);
    await provide(context);
  },
  page: async ({ page }, provide, testInfo) => {
    if (!recordingVideo) return provide(page);
    const videoPath = testInfo.outputPath("video.mp4");
    const { attachRecorder } = await import("playwright-recorder-plus");
    const recorder = await attachRecorder(page, { path: videoPath });
    try {
      await provide(page);
    } finally {
      await recorder.stop();
      await recorder.finalized;
      await testInfo.attach("video", {
        path: videoPath,
        contentType: "video/mp4",
      });
    }
  },
  request: async ({ request }, provide) => {
    retryStaleKeepAlive(request);
    await provide(request);
  },
  // Miniflare does not run the scheduled dispatcher that wakes derived Jobs.
  // Every profile settles projections through the real paged frontier.
  e2eDerivedRefresh: [
    async ({ e2eRuntime: _e2eRuntime }, provide) => {
      const { withDerivedRefresh } = await derivedRefresh();
      await withDerivedRefresh(await openFixtureDb(), provide);
    },
    { auto: true },
  ],
  e2eFailureDiagnostics: [
    async ({ e2eRuntime }, provide, testInfo) => {
      // The harness is shared by every test in this Playwright worker.
      e2eRuntime.clearLogs();
      await provide();
      if (testInfo.status === testInfo.expectedStatus) return;
      // A structured attachment replaces the harness's stdout-only debug()
      // dump; the run reporter copies it into the sanitized E2E bundle.
      await testInfo.attach(WORKERD_LOGS_ATTACHMENT, {
        body: JSON.stringify(e2eRuntime.getLogs(), null, 2),
        contentType: "application/json",
      });
      testInfo.annotations.push({
        type: WORKERD_EXPLORER_ANNOTATION,
        description: e2eRuntime.explorerUrl,
      });
    },
    { auto: true },
  ],
});

export { expect, recordingVideo, test };
