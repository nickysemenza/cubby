import { buildActorContext } from "@cubby/schemas/context";
import { parseEntityId, parseShortcodeFor } from "@cubby/schemas/identifiers";
import { coordinatorModelFor } from "@cubby/schemas/import-run-agent";
import {
  storedPhotoRunInput,
  type PhotoInventoryRunInput,
} from "@cubby/schemas/photo-import-run";
import { generateShortcode } from "@cubby/schemas/values/shortcode";
import { and, eq } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

import { wakeCloudImageJobsAfterCommit } from "~/domains/image-processing/server/repo/cloud-image-wake";
import {
  claimImageProcessingJob,
  completeImageProcessingJob,
} from "~/domains/image-processing/server/repo/image-processing";
import {
  IMAGE_APPLE_DESCRIPTION_PROCESSOR_REVISION,
  IMAGE_DESCRIPTION_PROCESSOR_REVISION,
} from "~/domains/image-processing/server/repo/processor-policy";
import { findReusableImagesBySha256 } from "~/domains/photo-import/server/repo/photo-import";
import { productionPhotoImportCommitPorts } from "~/domains/photo-import/server/repo/photo-import-commit";
import {
  finalizePhotoRun,
  startGuardedPhotoCoordinator,
  startPhotoInventoryRun,
} from "~/domains/photo-import/server/repo/run/photo-run";
import { retireSettledCoordinatorsPage } from "~/domains/purchase-import/server/repo/run-retirement";
import {
  ensurePurchaseAgentOAuthClient,
  PURCHASE_AGENT_OAUTH_CLIENT_ID,
} from "~/domains/run/server/repo/agent-auth";
import { ensureRun } from "~/domains/run/server/repo/ensure-run";
import { readRun as readRunRecord } from "~/domains/run/server/repo/run";
import { controlRun } from "~/domains/run/server/repo/run-control";
import {
  getRunWorkProgress,
  sampleRunWork,
} from "~/domains/run/server/repo/work-progress";
import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import {
  getDb,
  withAfterCommitScope,
  withTransactionDatabase,
} from "~/server/db/helpers/core";
import {
  image,
  imageProcessingJob,
  ledgerParty,
  oauthRefreshToken,
  session,
  photoGroupProposal,
  photoRunImage,
  run as runTable,
  runPushRegistration,
} from "~/server/db/schema";
import { buildCrudServices, requireActor } from "~/server/http/request-context";
import { createMcpServer } from "~/server/mcp/server";
import { captureBackgroundQueue } from "~/server/testing/background-queue";
import { callMcpTool } from "~/server/testing/mcp-test-utils";
import {
  createImageFixture,
  insertEntityFixtures,
} from "~/server/testing/repo.fixtures";
import { createTestRequestContext } from "~/server/testing/request-context";

import {
  admitPhotoRunBatch,
  advancePhotoRun,
  advanceWaitingPhotoRuns,
  EXCLUDED_FAILED_DESCRIPTION_REASON,
  excludeFailedPhotoRunImages,
  startPhotoGroupingForActor,
  readPhotoRunSnapshot,
  sealPhotoRunBatch,
  setPhotoRunProcessor,
} from "./lifecycle";
import { advancePhotoRunsForImageWithRepair } from "./photo-run-advance";
import { schedulePhotoRunImageProcessing } from "./photo-run-schedule";
import { listPhotoGroupProposals, proposePhotoGroups } from "./proposals";
import {
  pushPhotoRunRegistrations,
  registerPhotoRunLiveActivity,
  registerPhotoRunNotification,
  type ApnsTransport,
} from "./run-push";

// Failure modes this file guards (written before the lifecycle):
// 1. Pi groups part of a batch still finalizing in 100-photo chunks.
// 2. A replayed admission inflates the batch count or shifts positions.
// 3. A failed description is grouped as a bare photo, or "continue without"
//    deletes the photo instead of keeping it as a reasoned skip.
// 4. New photos leave stale proposals, erase committed groups, or let the
//    superseded coordinator generation overwrite the regrouped Run.
// 5. An external (Claude/Codex) Run dispatches Pi.
// 6. A replayed createRun opens a second Run.
// 7. A non-initiating device registers, unchanged state is re-pushed, or an
//    APNs error stores the push token.
// 8. A settled coordinator that handed off for review still reads as grouping.
// 9. Readiness judged on one input dispatches Pi after an admission or
//    switch to external changed it.
// 10. A late finalize lands new photos in a sealed batch (or another open
//     batch's id) after grouping could start; a replay must still succeed.
// 11. Reopening a Run stopped for review leaves its photos unresolved.
// 12. A pending photo with no description job (scheduling never ran) lets
//     grouping start.
// 13. A push delivered with an old token ends a freshly registered Activity.
// 14. Opt-in alerts need a Live Activity, repeat within one phase, stop
//     after the first ready phase, mark a replaced token, or keep sending
//     after the member turns them off.
// 15. A fully approved (completed) Run cannot take a new batch, or reopens
//     with its committed work disturbed; a failed Run reopens.
// 16. A Cubby Run whose coordinator was retired accepts a batch it can never
//     group; retirement lands on a Run reopened while being disposed.
// 17. A manual Start grouping on a chosen-processor Run bypasses the
//     description barrier.
// 18. Dispatch passes on a matching input while a description is in flight.
// 19. A registration failure carries the bare push token in its error chain.
// 20. Re-registering the same token, or two overlapping advances, repeat an
//     alert already sent.
// 21. A Run stopped for review with only unresolved photos reads completed.
// 22. A push is addressed to a topic its registering app build does not own
//     (Mac Debug's `.dev` bundle), or a development build gets a Live
//     Activity it has no extension for.
// 23. A late response for an old app identity or APNs environment ends or
//     overwrites a corrected same-token registration.
// 24. A previous batch's late APNs refusal ends a new batch's subscription.
// 25. A paused Run is taken over without the explicit flag, by a Pi, or while
//     photos are still uploading or undescribed; a refused takeover unpauses
//     it; or the old coordinator writes, or a new one starts, afterwards.

describe("photo run lifecycle", () => {
  const ctx = withTestDb();
  let backgroundQueue: ReturnType<typeof captureBackgroundQueue>;
  beforeEach(() => {
    backgroundQueue = captureBackgroundQueue();
  });
  afterEach(() => {
    backgroundQueue.restore();
  });

  const seedRun = async (input: {
    processor: "cubby" | "external";
    open?: boolean;
    images?: number;
    describe?: "pending" | "failed" | "skipped" | "ready" | "none";
    generation?: boolean;
  }) => {
    // One member party per login; a test seeding two Runs reuses it.
    const party =
      (
        await getDb(ctx.db)
          .select()
          .from(ledgerParty)
          .where(
            and(
              eq(ledgerParty.userId, ctx.actor.userId),
              eq(ledgerParty.kind, "member"),
            ),
          )
          .limit(1)
      )[0] ??
      (await insertWithShortcode(ctx.db, "ledgerParty", {
        name: "Lifecycle Member",
        kind: "member" as const,
        userId: ctx.actor.userId,
      }));
    const id = await ensureRun(ctx.db, ctx.actor, {
      purpose: "photo_inventory",
      trigger: "manual",
      execution: false,
    });
    const runInput: PhotoInventoryRunInput = {
      kind: "photo_inventory",
      processor: input.processor,
      batches: [
        {
          clientBatchId: crypto.randomUUID(),
          imageCount: input.images ?? 2,
          positionOffset: 0,
          state: input.open ? "open" : "sealed",
        },
      ],
    };
    const [run] = await getDb(ctx.db)
      .update(runTable)
      .set({
        ledgerPartyId: party.id,
        actorUserId: ctx.actor.userId,
        actorName: "Lifecycle Tester",
        actorEmail: "test@example.com",
        actorLedgerPartyShortcode: party.shortcode,
        actorLedgerPartyName: party.name,
        actorLedgerPartyKind: "member",
        agentSessionId: `photo-lifecycle-test:${id}`,
        dispatchEventId: input.generation ? crypto.randomUUID() : null,
        coordinatorStartedAt: input.generation ? new Date() : null,
        coordinatorModel: coordinatorModelFor("photo_inventory"),
        status: "running",
        input: runInput,
      })
      .where(eq(runTable.id, id))
      .returning();
    if (!run) throw new Error("fixture: run not created");
    const images = await Promise.all(
      Array.from({ length: input.images ?? 2 }, (_, index) =>
        createImageFixture(ctx.db, `lifecycle-${crypto.randomUUID()}-${index}`),
      ),
    );
    await getDb(ctx.db)
      .insert(photoRunImage)
      .values(
        images.map((entry, index) => ({
          runId: run.id,
          imageId: parseEntityId("image", entry.id),
          position: index,
          state: "pending" as const,
          targetFingerprint: `fixture-${crypto.randomUUID()}`,
        })),
      );
    // A chosen-processor Run requires a description job per photo; "none"
    // models a finalize whose scheduling never ran.
    const describe = input.describe ?? "ready";
    if (describe !== "none")
      for (const entry of images) {
        // `createImageFixture` leaves the hash null; a description job is
        // current only for its Image's hash, so give each a synthetic one.
        const sha256 = crypto.randomUUID().replaceAll("-", "").padEnd(64, "0");
        await getDb(ctx.db)
          .update(image)
          .set({ sha256 })
          .where(eq(image.id, parseEntityId("image", entry.id)));
        await insertEntityFixtures(ctx.db, imageProcessingJob, "imageJob", [
          {
            lane: "cloud",
            shortcode: generateShortcode("imageJob"),
            imageId: parseEntityId("image", entry.id),
            kind: "describe_image",
            state: describe,
            sourceContentHash: sha256,
            processorRevision: IMAGE_DESCRIPTION_PROCESSOR_REVISION,
            runId: run.id,
            lastError:
              describe === "failed" || describe === "skipped"
                ? "synthetic failure"
                : null,
          },
        ]);
      }
    return {
      run,
      batch: runInput.batches[0]!,
      codes: images.map((entry) => parseShortcodeFor("image", entry.shortcode)),
    };
  };

  // Sharing photo reads must retain proposal cross-check inputs and see jobs
  // settled after a previous request; request reuse must never become a cache.
  it("keeps snapshot proposals and lifecycle fresh across image job updates", async () => {
    const { run, codes } = await seedRun({
      processor: "cubby",
      generation: true,
    });
    await proposePhotoGroups(
      ctx.db,
      buildCrudServices,
      {
        runId: run.shortcode,
        groups: [
          {
            groupKey: "shared-read",
            images: [{ id: codes[0]!, purpose: "item" }],
            product: {
              kind: "create",
              create: { name: "Synthetic Shared Item" },
            },
          },
        ],
      },
      "coordinator",
      run.dispatchEventId!,
    );
    const before = await readPhotoRunSnapshot(ctx.db, run.shortcode);
    expect(
      before.review.proposals.map((proposal) => proposal.groupKey),
    ).toEqual(["shared-read"]);
    expect(before.lifecycle.failedImageIds).toEqual([]);
    await getDb(ctx.db)
      .update(imageProcessingJob)
      .set({ state: "failed", lastError: "Synthetic processing failure" })
      .where(eq(imageProcessingJob.runId, run.id));
    const after = await readPhotoRunSnapshot(ctx.db, run.shortcode);
    expect(after.lifecycle.failedImageIds).toEqual(codes);
    expect(before.lifecycle.failedImageIds).toEqual([]);
  });

  const readRun = async (id: string) => {
    const [row] = await getDb(ctx.db)
      .select()
      .from(runTable)
      .where(eq(runTable.id, parseEntityId("run", id)));
    return row!;
  };

  it("dispatches sealed, described photos after connecting the agent even when a member group is already present", async () => {
    const { run, batch, codes } = await seedRun({
      processor: "cubby",
      open: true,
    });
    await proposePhotoGroups(
      ctx.db,
      buildCrudServices,
      {
        runId: run.shortcode,
        groups: [
          {
            groupKey: "member-kept",
            images: [{ id: codes[0]!, purpose: "item" }],
            product: { kind: "create", create: { name: "Synthetic Trousers" } },
          },
        ],
      },
      "member",
    );
    const [source] = await getDb(ctx.db)
      .select({ id: image.id, sha256: image.sha256 })
      .from(image)
      .where(eq(image.shortcode, codes[1]!));
    if (!source?.sha256) throw new Error("fixture: missing verified hash");
    await getDb(ctx.db)
      .update(imageProcessingJob)
      .set({ state: "pending" })
      .where(eq(imageProcessingJob.imageId, source.id));

    const waiting = await advancePhotoRun(ctx.db, run.shortcode);
    expect(waiting.phase).toBe("waiting_for_upload");
    expect((await readRun(run.id)).dispatchEventId).toBeNull();
    const sealed = await sealPhotoRunBatch(ctx.db, {
      runId: run.shortcode,
      clientBatchId: batch.clientBatchId,
    });
    expect(sealed.lifecycle.phase).toBe("describing");

    await insertEntityFixtures(ctx.db, imageProcessingJob, "imageJob", [
      {
        lane: "device",
        shortcode: generateShortcode("imageJob"),
        imageId: source.id,
        kind: "describe_image",
        state: "ready",
        sourceContentHash: source.sha256,
        processorRevision: IMAGE_APPLE_DESCRIPTION_PROCESSOR_REVISION,
        supersededAt: new Date(),
        result: {
          kind: "describe_image",
          status: "completed",
          description: {
            description: "A pair of synthetic trousers",
            claims: [],
          },
        },
        runId: run.id,
      },
    ]);
    await advancePhotoRunsForImageWithRepair(
      ctx.db,
      source.id,
      schedulePhotoRunImageProcessing,
    );
    expect((await readRun(run.id)).dispatchError).toMatch(
      /Connect the Cubby agent/,
    );

    await ensurePurchaseAgentOAuthClient(ctx.db);
    const sessionId = crypto.randomUUID();
    await getDb(ctx.db)
      .insert(session)
      .values({
        id: sessionId,
        token: crypto.randomUUID(),
        userId: ctx.actor.userId,
        expiresAt: new Date(Date.now() + 3600_000),
        updatedAt: new Date(),
      });
    await getDb(ctx.db)
      .insert(oauthRefreshToken)
      .values({
        id: crypto.randomUUID(),
        token: crypto.randomUUID(),
        clientId: PURCHASE_AGENT_OAUTH_CLIENT_ID,
        userId: ctx.actor.userId,
        sessionId,
        scopes: ["offline_access"],
      });

    await advanceWaitingPhotoRuns(ctx.db);
    const snapshot = await readPhotoRunSnapshot(ctx.db, run.shortcode);
    expect(snapshot.run.dispatchEventId).not.toBeNull();
    expect(snapshot.lifecycle).toMatchObject({
      phase: "grouping",
      describedImageCount: 2,
      dispatchError: null,
    });
    expect(snapshot.review.proposals).toMatchObject([
      { groupKey: "member-kept", state: "proposed", origin: "member" },
    ]);
    expect(
      snapshot.images.find((photo) => photo.id === codes[1])?.describe,
    ).toBe("pending");
  });

  // Regression: the Overview read "Reviewing images 0 of N, 0 failed" while the
  // Run was still waiting on descriptions, some of them reused from earlier.
  it("reports a chosen-processor Run's descriptions, grouping coverage, then review", async () => {
    const { run, codes } = await seedRun({
      processor: "cubby",
      images: 3,
      describe: "pending",
    });
    const progress = async () =>
      (await getRunWorkProgress(ctx.db, run.shortcode))!;
    const settle = async (
      code: string,
      state: "ready" | "failed",
      completedAt: Date,
    ) => {
      const [source] = await getDb(ctx.db)
        .select({ id: image.id })
        .from(image)
        .where(eq(image.shortcode, parseShortcodeFor("image", code)));
      await getDb(ctx.db)
        .update(imageProcessingJob)
        .set({ state, completedAt, runId: null })
        .where(eq(imageProcessingJob.imageId, source!.id));
    };
    await settle(
      codes[0]!,
      "ready",
      new Date(run.startedAt.getTime() - 60_000),
    );
    await settle(
      codes[1]!,
      "failed",
      new Date(run.startedAt.getTime() + 1_000),
    );

    expect((await progress()).current).toMatchObject({
      phase: "describe_images",
      label: "Describing photos",
      processed: 2,
      total: 3,
      failures: 1,
      // Settled counts include reused results, so they are not a pace.
      ratePerSecond: null,
      etaSeconds: null,
    });

    await settle(codes[2]!, "ready", new Date(run.startedAt.getTime() + 2_000));
    expect((await progress()).current).toMatchObject({
      label: "Photo descriptions need attention",
      processed: 3,
      failures: 1,
    });

    await settle(codes[1]!, "ready", new Date(run.startedAt.getTime() + 3_000));
    const propose = (groupKey: string, ids: typeof codes) =>
      proposePhotoGroups(
        ctx.db,
        buildCrudServices,
        {
          runId: run.shortcode,
          groups: [
            {
              groupKey,
              images: ids.map((id) => ({ id, purpose: "item" as const })),
              product: {
                kind: "create" as const,
                create: { name: `Synthetic ${groupKey}` },
              },
            },
          ],
        },
        "member",
      );
    await propose("first", [codes[0]!]);
    expect(await progress()).toMatchObject({
      current: {
        phase: "group_images",
        label: "Grouping photos",
        processed: 1,
        total: 3,
        failures: 0,
      },
      completed: [],
    });

    await propose("second", [codes[1]!, codes[2]!]);
    expect(await progress()).toMatchObject({
      current: {
        phase: "review_images",
        label: "Member review",
        processed: 0,
        total: 3,
        ratePerSecond: null,
      },
      completed: [],
    });
  });

  // Regression: upload and grouping divided the roster by the Run's age, and a
  // failed device analysis replaced the cloud stage with device preparation.
  it("reports a chosen-processor stage without a pace or device failures, and keeps legacy counts", async () => {
    const { run } = await seedRun({
      processor: "cubby",
      open: true,
      describe: "pending",
    });
    const progress = async () =>
      (await getRunWorkProgress(ctx.db, run.shortcode))!.current;
    const unpaced = { ratePerSecond: null, etaSeconds: null, failures: 0 };
    await getDb(ctx.db)
      .update(runTable)
      .set({ updatedAt: new Date(run.startedAt.getTime() + 10_000) })
      .where(eq(runTable.id, run.id));
    await getDb(ctx.db)
      .update(photoRunImage)
      .set({ deviceWorkState: "failed" })
      .where(eq(photoRunImage.runId, run.id));
    expect(await progress()).toMatchObject({
      ...unpaced,
      phase: "upload_images",
      processed: 2,
      total: 2,
    });

    await getDb(ctx.db)
      .update(runTable)
      .set({ input: null })
      .where(eq(runTable.id, run.id));
    expect(await progress()).toMatchObject({
      phase: "prepare_images",
      label: "Preparing images",
      processed: 2,
      total: 2,
      failures: 2,
    });

    await getDb(ctx.db)
      .update(photoRunImage)
      .set({ deviceWorkState: null })
      .where(eq(photoRunImage.runId, run.id));
    expect(await progress()).toMatchObject({
      phase: "review_images",
      label: "Reviewing images",
      processed: 0,
      total: 2,
    });
  });

  // Regression: lists and the record kept showing a saved review stage after
  // the live lifecycle had moved back to grouping.
  it("does not report a chosen-processor Run's saved samples on its record", async () => {
    const { run } = await seedRun({ processor: "cubby", generation: true });
    const saved = sampleRunWork(
      undefined,
      {
        phase: "review_images",
        label: "Reviewing images",
        unit: "images",
        processed: 0,
        total: 2,
        failures: 0,
      },
      { startedAt: run.startedAt, sampledAt: run.startedAt, finished: false },
    );
    await getDb(ctx.db)
      .update(runTable)
      .set({
        liveProgress: {
          generation: run.dispatchEventId!,
          sequence: 0,
          eventId: "synthetic:saved-work",
          phase: "synthetic-progress",
          currentItem: null,
          awaitingApproval: false,
          detail: null,
          createdAt: run.startedAt.toISOString(),
          work: saved,
        },
      })
      .where(eq(runTable.id, run.id));

    expect(await readRunRecord(ctx.db, run.shortcode)).toMatchObject({
      workProgress: null,
      progressMeter: null,
      outcomeLine: "Nothing changed yet",
    });

    // A Run without a processor choice still has only its saved samples.
    await getDb(ctx.db)
      .update(runTable)
      .set({ input: null })
      .where(eq(runTable.id, run.id));
    expect(await readRunRecord(ctx.db, run.shortcode)).toMatchObject({
      workProgress: { current: { phase: "review_images" } },
      progressMeter: { done: 0, total: 2, unit: "images" },
    });
  });

  it("replays an admission without inflating the plan or moving positions", async () => {
    const { run } = await seedRun({ processor: "external", images: 3 });
    const clientBatchId = crypto.randomUUID();
    const first = await admitPhotoRunBatch(ctx.db, {
      runId: run.shortcode,
      clientBatchId,
      imageCount: 4,
    });
    const replay = await admitPhotoRunBatch(ctx.db, {
      runId: run.shortcode,
      clientBatchId,
      imageCount: 4,
    });
    expect(first.positionOffset).toBe(3);
    expect(replay.positionOffset).toBe(3);
    expect(replay.lifecycle.plannedImageCount).toBe(7);
    expect(replay.lifecycle.openBatchCount).toBe(1);
  });

  it("prefers a reusable Run image but falls back when its bytes go missing", async () => {
    const { run, codes } = await seedRun({
      processor: "external",
      images: 1,
      describe: "none",
    });
    const sha256 = "e".repeat(64);
    const integrity = {
      status: "UPLOADED" as const,
      sha256,
      width: 16,
      height: 16,
      renderStatus: "verified" as const,
      storageStatus: "available" as const,
      verifiedAt: new Date(),
    };
    await getDb(ctx.db)
      .update(image)
      .set(integrity)
      .where(eq(image.shortcode, codes[0]!));
    const alternative = await createImageFixture(
      ctx.db,
      "same bytes",
      integrity,
    );
    expect(
      (await findReusableImagesBySha256(ctx.db, [sha256], run.id)).get(sha256),
    ).toEqual({ shortcode: codes[0] });
    await getDb(ctx.db)
      .update(image)
      .set({ storageStatus: "missing" })
      .where(eq(image.shortcode, codes[0]!));
    expect(
      (await findReusableImagesBySha256(ctx.db, [sha256], run.id)).get(sha256),
    ).toEqual({ shortcode: alternative.shortcode });
  });

  it("refuses a 501st upload batch without losing the admitted replay", async () => {
    const { run } = await seedRun({ processor: "external", images: 1 });
    const input = storedPhotoRunInput.parse((await readRun(run.id)).input)!;
    const batches = Array.from({ length: 500 }, (_, positionOffset) => ({
      clientBatchId: crypto.randomUUID(),
      imageCount: 1,
      positionOffset,
      state: "sealed" as const,
    }));
    await getDb(ctx.db)
      .update(runTable)
      .set({ input: { ...input, batches } })
      .where(eq(runTable.id, run.id));
    await expect(
      admitPhotoRunBatch(ctx.db, {
        runId: run.shortcode,
        clientBatchId: crypto.randomUUID(),
        imageCount: 1,
      }),
    ).rejects.toThrow("at most 500 upload batches");
    expect((await readRun(run.id)).input).toEqual({ ...input, batches });
    const [last] = batches.slice(-1);
    await expect(
      admitPhotoRunBatch(ctx.db, {
        runId: run.shortcode,
        clientBatchId: last!.clientBatchId,
        imageCount: last!.imageCount,
      }),
    ).resolves.toMatchObject({ positionOffset: 499 });
  });

  // Regression (RUN-6KHAT): a skipped description counted as described, so
  // the coordinator started on photos it had no description for.
  it("holds a skipped description for the member instead of dispatching", async () => {
    const { run, codes } = await seedRun({
      processor: "cubby",
      describe: "skipped",
    });
    const blocked = await advancePhotoRun(ctx.db, run.shortcode);
    expect(blocked.phase).toBe("needs_attention");
    expect(blocked.failedImageIds).toEqual(expect.arrayContaining(codes));
    expect((await readRun(run.id)).dispatchEventId).toBeNull();
    await excludeFailedPhotoRunImages(ctx.db, {
      runId: run.shortcode,
      imageIds: codes,
    });
    expect(
      (await readPhotoRunSnapshot(ctx.db, run.shortcode)).lifecycle.phase,
    ).not.toBe("needs_attention");
  });

  it("leaves a failed target pending when finalize still owns its Image lock", async () => {
    const { run, codes } = await seedRun({
      processor: "external",
      images: 1,
      describe: "failed",
    });
    await withTransactionDatabase(ctx.db, async (holder) => {
      await getDb(holder)
        .select({ id: image.id })
        .from(image)
        .where(eq(image.shortcode, codes[0]!))
        .for("update");
      await expect(
        excludeFailedPhotoRunImages(ctx.db, {
          runId: run.shortcode,
          imageIds: codes,
        }),
      ).rejects.toThrow("is unavailable or is being updated");
    });
    const [target] = await getDb(ctx.db)
      .select({ state: photoRunImage.state })
      .from(photoRunImage)
      .where(eq(photoRunImage.runId, run.id));
    expect(target?.state).toBe("pending");
    await expect(
      excludeFailedPhotoRunImages(ctx.db, {
        runId: run.shortcode,
        imageIds: codes,
      }),
    ).resolves.toMatchObject({ skippedImageCount: 1 });
  });

  it("holds failed descriptions for the member and keeps excluded photos as reasoned skips", async () => {
    const pending = await seedRun({ processor: "cubby", describe: "pending" });
    expect(
      (await readPhotoRunSnapshot(ctx.db, pending.run.shortcode)).lifecycle
        .phase,
    ).toBe("describing");

    const { run, codes } = await seedRun({
      processor: "cubby",
      describe: "failed",
    });
    const blocked = await advancePhotoRun(ctx.db, run.shortcode);
    expect(blocked.phase).toBe("needs_attention");
    expect(blocked.failedImageIds).toEqual(expect.arrayContaining(codes));
    expect((await readRun(run.id)).dispatchEventId).toBeNull();

    await excludeFailedPhotoRunImages(ctx.db, {
      runId: run.shortcode,
      imageIds: codes,
    });
    const targets = await getDb(ctx.db)
      .select({
        state: photoRunImage.state,
        skipReason: photoRunImage.skipReason,
        imageId: photoRunImage.imageId,
      })
      .from(photoRunImage)
      .where(eq(photoRunImage.runId, run.id));
    expect(targets.map((target) => target.state)).toEqual([
      "skipped",
      "skipped",
    ]);
    expect(
      targets.every(
        (target) => target.skipReason === EXCLUDED_FAILED_DESCRIPTION_REASON,
      ),
    ).toBe(true);
    const kept = await getDb(ctx.db)
      .select({ deletedAt: image.deletedAt })
      .from(image)
      .where(eq(image.id, targets[0]!.imageId));
    expect(kept[0]?.deletedAt).toBeNull();
  });

  it("regroups unapproved photos on a new batch, keeps committed groups, and fences the old coordinator", async () => {
    const { run, codes } = await seedRun({
      processor: "cubby",
      images: 2,
      generation: true,
    });
    await proposePhotoGroups(
      ctx.db,
      buildCrudServices,
      {
        runId: run.shortcode,
        groups: [
          {
            groupKey: "stale",
            images: [{ id: codes[0]!, purpose: "item" }],
            product: {
              kind: "create",
              create: { name: "Synthetic Stale Item" },
            },
          },
        ],
      },
      "coordinator",
      run.dispatchEventId!,
    );
    await getDb(ctx.db)
      .insert(photoGroupProposal)
      .values({
        runId: run.id,
        groupKey: "approved",
        state: "committed",
        productKind: "create",
        productCreate: { name: "Synthetic Approved Item" },
        committedAt: new Date(),
      });

    await admitPhotoRunBatch(ctx.db, {
      runId: run.shortcode,
      clientBatchId: crypto.randomUUID(),
      imageCount: 1,
    });

    const keys = (
      await listPhotoGroupProposals(ctx.db, run.shortcode)
    ).proposals.map((group) => [group.groupKey, group.state]);
    expect(keys).toEqual([["approved", "committed"]]);
    expect((await readRun(run.id)).dispatchEventId).toBeNull();

    const stale = {
      runId: run.shortcode,
      groups: [
        {
          groupKey: "late",
          images: [{ id: codes[1]!, purpose: "item" as const }],
          product: {
            kind: "create" as const,
            create: { name: "Synthetic Late Item" },
          },
        },
      ],
    };
    const oldGeneration = run.dispatchEventId!;
    await expect(
      proposePhotoGroups(
        ctx.db,
        buildCrudServices,
        stale,
        "coordinator",
        oldGeneration,
      ),
    ).rejects.toThrow(/generation is no longer active/);
    // Unsigned coordinator calls are refused outright.
    await expect(
      proposePhotoGroups(ctx.db, buildCrudServices, stale, "coordinator"),
    ).rejects.toThrow(/generation is no longer active/);

    // The next generation is dispatched and acknowledged; the superseded
    // coordinator is still refused while the new one writes.
    const newGeneration = crypto.randomUUID();
    await getDb(ctx.db)
      .update(runTable)
      .set({ dispatchEventId: newGeneration, coordinatorStartedAt: new Date() })
      .where(eq(runTable.id, run.id));
    await expect(
      proposePhotoGroups(
        ctx.db,
        buildCrudServices,
        stale,
        "coordinator",
        oldGeneration,
      ),
    ).rejects.toThrow(/generation is no longer active/);
    await proposePhotoGroups(
      ctx.db,
      buildCrudServices,
      stale,
      "coordinator",
      newGeneration,
    );
    const [fresh] = await getDb(ctx.db)
      .select({ origin: photoGroupProposal.origin })
      .from(photoGroupProposal)
      .where(
        and(
          eq(photoGroupProposal.runId, run.id),
          eq(photoGroupProposal.groupKey, "late"),
        ),
      );
    expect(fresh?.origin).toBe("coordinator");

    await proposePhotoGroups(ctx.db, buildCrudServices, stale, "member");
    const [late] = await getDb(ctx.db)
      .select({ origin: photoGroupProposal.origin })
      .from(photoGroupProposal)
      .where(
        and(
          eq(photoGroupProposal.runId, run.id),
          eq(photoGroupProposal.groupKey, "late"),
        ),
      );
    expect(late?.origin).toBe("member");
    await admitPhotoRunBatch(ctx.db, {
      runId: run.shortcode,
      clientBatchId: crypto.randomUUID(),
      imageCount: 1,
    });
    const preserved = (await listPhotoGroupProposals(ctx.db, run.shortcode))
      .proposals;
    expect(
      preserved.map((group) => [group.groupKey, group.origin]),
    ).toContainEqual(["late", "member"]);
  });

  describe("paused Run handoff", () => {
    const client = "synthetic-client";
    const session = buildActorContext(ctx.actor.userId, "mcp", {
      oauthClientId: client,
      agentId: `member-session:${client}`,
    });
    const group = (groupKey: string, id: string) => ({
      groupKey,
      images: [
        { id: parseShortcodeFor("image", id), purpose: "item" as const },
      ],
      product: {
        kind: "create" as const,
        create: { name: `Synthetic Handoff ${groupKey}` },
      },
    });
    /** The published MCP tool, as a direct Claude/Codex session calls it. */
    const propose = (
      runId: string,
      groups: ReturnType<typeof group>[],
      extra: Record<string, unknown> = {},
      actorContext = session,
    ) =>
      callMcpTool(
        createMcpServer(),
        "run",
        {
          action: "propose_groups",
          input: { runId, groups, resultDetail: "compact", ...extra },
          _runExecution: { run: runId, operationId: crypto.randomUUID() },
        },
        {
          ...requireActor(
            createTestRequestContext(ctx.db, {
              auth: { userId: actorContext.userId },
            }),
          ),
          actorContext,
        },
      );
    const pause = (runPublicId: string) =>
      controlRun(ctx.db, ctx.actor, { runPublicId, action: "pause" });
    const takeOver = { takeOverPausedRun: true };

    it("publishes chunks from a direct session and fences the old coordinator", async () => {
      const { run, batch, codes } = await seedRun({
        processor: "cubby",
        images: 4,
        generation: true,
      });
      const generation = run.dispatchEventId!;
      const defaults = { stockIntent: "evidence" as const, locationId: null };
      await getDb(ctx.db)
        .update(runTable)
        .set({ input: { ...storedPhotoRunInput.parse(run.input)!, defaults } })
        .where(eq(runTable.id, run.id));
      await proposePhotoGroups(
        ctx.db,
        buildCrudServices,
        { runId: run.shortcode, groups: [group("pi-saved", codes[0]!)] },
        "coordinator",
        generation,
      );
      await pause(run.shortcode);

      // Pause still refuses an ordinary external write.
      const plain = await propose(run.shortcode, [group("one", codes[1]!)]);
      expect(plain.isError).toBe(true);
      expect((await readRun(run.id)).status).toBe("paused");

      const first = await propose(
        run.shortcode,
        [group("one", codes[1]!)],
        takeOver,
      );
      expect(first).not.toMatchObject({ isError: true });
      const handed = await readRun(run.id);
      expect(handed).toMatchObject({
        status: "needs_review",
        dispatchEventId: null,
        failureCode: null,
        ledgerPartyId: run.ledgerPartyId,
        actorUserId: run.actorUserId,
      });
      expect(storedPhotoRunInput.parse(handed.input)).toMatchObject({
        processor: "external",
        defaults,
        batches: [batch],
      });

      // A replay with the flag and a later chunk without it both land.
      for (const extra of [takeOver, {}]) {
        const next = await propose(
          run.shortcode,
          [group("one", codes[1]!), group("two", codes[2]!)],
          extra,
        );
        expect(next).not.toMatchObject({ isError: true });
      }
      for (const stale of [generation, undefined])
        await expect(
          proposePhotoGroups(
            ctx.db,
            buildCrudServices,
            { runId: run.shortcode, groups: [group("late", codes[3]!)] },
            "coordinator",
            stale,
          ),
        ).rejects.toThrow(/generation is no longer active/);

      // Nothing restarts Pi, and nothing was approved or dropped.
      await advancePhotoRun(ctx.db, run.shortcode);
      await advanceWaitingPhotoRuns(ctx.db);
      await expect(
        controlRun(ctx.db, ctx.actor, {
          runPublicId: run.shortcode,
          action: "resume",
        }),
      ).rejects.toThrow(/fenced in needs_review/);
      const list = await listPhotoGroupProposals(ctx.db, run.shortcode);
      expect(
        new Set(
          list.proposals.map((row) => [row.groupKey, row.origin, row.state]),
        ),
      ).toEqual(
        new Set([
          ["one", "external_agent", "proposed"],
          ["pi-saved", "coordinator", "proposed"],
          ["two", "external_agent", "proposed"],
        ]),
      );
      expect(list.unassignedImageIds).toEqual([codes[3]]);

      // Later photos reopen the Run without dispatching Pi or losing groups.
      await admitPhotoRunBatch(ctx.db, {
        runId: run.shortcode,
        clientBatchId: crypto.randomUUID(),
        imageCount: 1,
      });
      expect(await readRun(run.id)).toMatchObject({
        status: "running",
        dispatchEventId: null,
      });
      expect(
        (await listPhotoGroupProposals(ctx.db, run.shortcode)).proposals,
      ).toHaveLength(3);
    });

    it("leaves the Run paused when the takeover or its groups are refused", async () => {
      const ready = await seedRun({ processor: "cubby", generation: true });
      const open = await seedRun({
        processor: "cubby",
        open: true,
        generation: true,
      });
      const undescribed = await seedRun({
        processor: "cubby",
        describe: "pending",
        generation: true,
      });
      const refusals = [
        [open, /upload is not sealed/, session],
        [undescribed, /2 pending photos have no description/, session],
        [
          ready,
          /own Claude\/Codex session/,
          buildActorContext(ctx.actor.userId, "mcp", {
            agentId: "member-pi:synthetic",
          }),
        ],
      ] as const;
      const running = await propose(
        ready.run.shortcode,
        [group("one", ready.codes[0]!)],
        takeOver,
      );
      expect(JSON.stringify(running.content)).toMatch(/running, not paused/);
      for (const { run } of [ready, open, undescribed])
        await pause(run.shortcode);
      for (const [seeded, reason, actorContext] of refusals) {
        const result = await propose(
          seeded.run.shortcode,
          [group("one", seeded.codes[0]!)],
          takeOver,
          actorContext,
        );
        expect(result.isError).toBe(true);
        expect(JSON.stringify(result.content)).toMatch(reason);
      }
      // The handoff and its first chunk are one write.
      const foreign = await propose(
        ready.run.shortcode,
        [group("one", open.codes[0]!)],
        takeOver,
      );
      expect(foreign.isError).toBe(true);
      for (const { run } of [ready, open, undescribed]) {
        const row = await readRun(run.id);
        expect(row.status).toBe("paused");
        expect(row.dispatchEventId).toBe(run.dispatchEventId);
        expect(storedPhotoRunInput.parse(row.input)?.processor).toBe("cubby");
      }
    });
  });

  const syntheticCredentials = async (
    keyId = "SYNTHKEY03",
    teamId = "SYNTHTEAM3",
  ) => {
    const key = await crypto.subtle.generateKey(
      { name: "ECDSA", namedCurve: "P-256" },
      true,
      ["sign"],
    );
    const der = new Uint8Array(
      await crypto.subtle.exportKey("pkcs8", key.privateKey),
    );
    return {
      keyId,
      teamId,
      privateKey: `-----BEGIN PRIVATE KEY-----\n${btoa(String.fromCharCode(...der))}\n-----END PRIVATE KEY-----`,
    };
  };

  it("never dispatches Pi for an external Run", async () => {
    const { run } = await seedRun({ processor: "external", describe: "ready" });
    const lifecycle = await advancePhotoRun(ctx.db, run.shortcode);
    expect(lifecycle.phase).toBe("ready_for_handoff");
    const row = await readRun(run.id);
    expect(row.dispatchEventId).toBeNull();
    expect(row.dispatchError).toBeNull();
  });

  it("returns the same Run when createRun is replayed with its batch id", async () => {
    const grouping = {
      processor: "cubby" as const,
      clientBatchId: crypto.randomUUID(),
      imageCount: 2,
    };
    await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Replay Member",
      kind: "member" as const,
      userId: ctx.actor.userId,
    });
    const first = await startPhotoInventoryRun(ctx.db, {
      actorUserId: ctx.actor.userId,
      grouping,
    });
    const replay = await startPhotoInventoryRun(ctx.db, {
      actorUserId: ctx.actor.userId,
      grouping,
      defaults: { stockIntent: "evidence", locationId: null },
    });
    expect(replay.publicId).toBe(first.publicId);
    // A retried capture keeps the original owned-items intent.
    expect(
      storedPhotoRunInput.parse((await readRun(first.id)).input)?.defaults,
    ).toEqual({
      stockIntent: "receive",
      locationId: null,
    });
  });

  it("registers only the initiating install and never stores the push token in an error", async () => {
    const { run } = await seedRun({ processor: "external", describe: "ready" });
    const initiatorDevice = await insertWithShortcode(ctx.db, "device", {
      name: "Synthetic Phone",
      platform: "ios",
    });
    const initiator = await insertWithShortcode(ctx.db, "deviceInstall", {
      deviceId: initiatorDevice.id,
      installationId: `lifecycle-${crypto.randomUUID()}`,
    });
    const otherDevice = await insertWithShortcode(ctx.db, "device", {
      name: "Synthetic Tablet",
      platform: "ios",
    });
    const other = await insertWithShortcode(ctx.db, "deviceInstall", {
      deviceId: otherDevice.id,
      installationId: `lifecycle-${crypto.randomUUID()}`,
    });
    await getDb(ctx.db)
      .update(runTable)
      .set({ deviceId: initiator.id })
      .where(eq(runTable.id, run.id));
    const pushToken = "a1b2c3d4e5f60718293a4b5c6d7e8f90";
    const input = {
      runId: parseShortcodeFor("run", run.shortcode),
      pushToken,
      apnsEnvironment: "development" as const,
      appIdentity: "production" as const,
    };
    await expect(
      registerPhotoRunLiveActivity(
        ctx.db,
        buildActorContext(ctx.actor.userId, "web", {
          deviceId: otherDevice.id,
          deviceInstallId: other.id,
        }),
        input,
      ),
    ).rejects.toThrow(/started on another install/);
    // No APNs credentials on the test host: registration succeeds and the
    // missing configuration is recorded instead of thrown.
    await registerPhotoRunLiveActivity(
      ctx.db,
      buildActorContext(ctx.actor.userId, "web", {
        deviceId: initiatorDevice.id,
        deviceInstallId: initiator.id,
      }),
      input,
    );

    const credentials = await syntheticCredentials("SYNTHKEY01", "SYNTHTEAM1");
    const requests: Parameters<ApnsTransport>[0][] = [];
    let status = 400;
    const transport: ApnsTransport = async (request) => {
      requests.push(request);
      return {
        status,
        reason: status === 200 ? null : `rejected ${request.pushToken}`,
      };
    };
    const lifecycle = (await readPhotoRunSnapshot(ctx.db, run.shortcode))
      .lifecycle;
    await pushPhotoRunRegistrations(
      ctx.db,
      run.id,
      run.shortcode,
      lifecycle,
      transport,
      credentials,
    );
    const [failed] = await getDb(ctx.db)
      .select()
      .from(runPushRegistration)
      .where(eq(runPushRegistration.runId, run.id));
    expect(failed?.lastError).toContain("[push-token]");
    expect(failed?.lastError).not.toContain(pushToken);

    status = 200;
    await pushPhotoRunRegistrations(
      ctx.db,
      run.id,
      run.shortcode,
      lifecycle,
      transport,
      credentials,
    );
    await pushPhotoRunRegistrations(
      ctx.db,
      run.id,
      run.shortcode,
      lifecycle,
      transport,
      credentials,
    );
    expect(requests).toHaveLength(2);
    const body = JSON.parse(requests[1]!.body) as {
      aps: { event: string; "content-state": { phase: string } };
    };
    expect(requests[1]!.headers["apns-push-type"]).toBe("liveactivity");
    // Ready for Claude/Codex is a resting state: the Activity ends there.
    expect(body.aps.event).toBe("end");
    expect(body.aps["content-state"].phase).toBe("ready_for_handoff");
    const [ended] = await getDb(ctx.db)
      .select()
      .from(runPushRegistration)
      .where(eq(runPushRegistration.runId, run.id));
    expect(ended?.endedAt).not.toBeNull();
  });

  it("refuses to dispatch on readiness judged against a superseded input", async () => {
    const { run } = await seedRun({ processor: "cubby" });
    const judged = storedPhotoRunInput.parse((await readRun(run.id)).input);
    if (!judged) throw new Error("fixture: photo input missing");
    await setPhotoRunProcessor(ctx.db, {
      runId: run.shortcode,
      processor: "external",
    });
    const started = await startGuardedPhotoCoordinator(ctx.db, {
      publicId: run.shortcode,
      actorUserId: ctx.actor.userId,
      expectedInput: judged,
    });
    expect(started).toBeNull();
    expect((await readRun(run.id)).dispatchEventId).toBeNull();
  });

  it("refuses new photos once their batch is sealed but replays finalized ones", async () => {
    await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Finalize Member",
      kind: "member" as const,
      userId: ctx.actor.userId,
    });
    const clientBatchId = crypto.randomUUID();
    const run = await startPhotoInventoryRun(ctx.db, {
      actorUserId: ctx.actor.userId,
      grouping: { processor: "external", clientBatchId, imageCount: 2 },
    });
    const stage = async (seed: string) => {
      const sha256 = seed.repeat(64);
      const staged = await createImageFixture(
        ctx.db,
        `lifecycle-finalize-${seed}`,
        {
          status: "PENDING",
          size: 16,
          sha256,
          width: 16,
          height: 16,
          renderStatus: null,
          storageStatus: "unverified",
          verifiedAt: new Date(),
        },
      );
      return { staged, sha256 };
    };
    const ports = (sha256: string) => ({
      ...productionPhotoImportCommitPorts,
      getObject: async () => new Response(new Uint8Array(16)),
      upload: async () => {},
      deleteObject: async () => {},
      inspect: async () => ({
        contentType: "image/png",
        width: 16,
        height: 16,
        detectedContentType: "image/png",
        sha256,
        renderStatus: "verified" as const,
        storageStatus: "available" as const,
        verifiedAt: new Date(),
      }),
    });
    const image = (
      entry: Awaited<ReturnType<typeof stage>>,
      position: number,
    ) => ({
      imageId: entry.staged.shortcode,
      position,
      sha256: entry.sha256,
      width: 16,
      height: 16,
    });
    const first = await stage("b");
    await finalizePhotoRun(
      ctx.db,
      { runId: run.publicId, clientBatchId, images: [image(first, 0)] },
      ctx.actor,
      ports(first.sha256),
    );
    await expect(
      finalizePhotoRun(
        ctx.db,
        { runId: run.publicId, images: [image(first, 0)] },
        ctx.actor,
        ports(first.sha256),
      ),
    ).rejects.toThrow(/needs the clientBatchId/);
    await sealPhotoRunBatch(ctx.db, { runId: run.publicId, clientBatchId });

    const late = await stage("c");
    await expect(
      finalizePhotoRun(
        ctx.db,
        { runId: run.publicId, clientBatchId, images: [image(late, 1)] },
        ctx.actor,
        ports(late.sha256),
      ),
    ).rejects.toThrow(/is sealed/);
    const replay = await finalizePhotoRun(
      ctx.db,
      { runId: run.publicId, clientBatchId, images: [image(first, 0)] },
      ctx.actor,
      ports(first.sha256),
    );
    expect(replay.alreadyFinalized).toEqual([first.staged.shortcode]);
  });

  it("restores unresolved photos to pending when a stopped Run takes a new batch", async () => {
    const { run } = await seedRun({ processor: "cubby", generation: true });
    await getDb(ctx.db)
      .update(photoRunImage)
      .set({ state: "unresolved" })
      .where(eq(photoRunImage.runId, run.id));
    await getDb(ctx.db)
      .update(runTable)
      .set({ status: "needs_review" })
      .where(eq(runTable.id, run.id));
    await admitPhotoRunBatch(ctx.db, {
      runId: run.shortcode,
      clientBatchId: crypto.randomUUID(),
      imageCount: 1,
    });
    const states = await getDb(ctx.db)
      .select({ state: photoRunImage.state })
      .from(photoRunImage)
      .where(eq(photoRunImage.runId, run.id));
    expect(states.map((row) => row.state)).toEqual(["pending", "pending"]);
    expect((await readRun(run.id)).status).toBe("running");
  });

  it("blocks grouping while a pending photo has no description job", async () => {
    const { run } = await seedRun({ processor: "cubby", describe: "none" });
    // The fixture Image was never uploaded, so the repair cannot schedule;
    // the Run must stay blocked rather than dispatch on bare photos.
    const lifecycle = await advancePhotoRun(ctx.db, run.shortcode);
    expect(lifecycle.phase).toBe("describing");
    const row = await readRun(run.id);
    expect(row.dispatchEventId).toBeNull();
    expect(row.dispatchError).toBeNull();
  });

  it("never ends a freshly registered Activity from a push made with the old token", async () => {
    const { run } = await seedRun({ processor: "external" });
    const device = await insertWithShortcode(ctx.db, "device", {
      name: "Synthetic Phone",
      platform: "ios",
    });
    const install = await insertWithShortcode(ctx.db, "deviceInstall", {
      deviceId: device.id,
      installationId: `lifecycle-${crypto.randomUUID()}`,
    });
    await getDb(ctx.db).insert(runPushRegistration).values({
      kind: "live_activity",
      runId: run.id,
      deviceId: install.id,
      pushToken: "0011223344556677",
      apnsEnvironment: "development",
      appIdentity: "production",
    });
    const credentials = await syntheticCredentials("SYNTHKEY02", "SYNTHTEAM2");
    // The device re-registers a fresh token while the old delivery is in flight.
    const transport: ApnsTransport = async () => {
      await getDb(ctx.db)
        .update(runPushRegistration)
        .set({
          pushToken: "8899aabbccddeeff",
          endedAt: null,
          lastStateKey: null,
        })
        .where(eq(runPushRegistration.runId, run.id));
      return { status: 200, reason: null };
    };
    const lifecycle = (await readPhotoRunSnapshot(ctx.db, run.shortcode))
      .lifecycle;
    await pushPhotoRunRegistrations(
      ctx.db,
      run.id,
      run.shortcode,
      lifecycle,
      transport,
      credentials,
    );
    const [row] = await getDb(ctx.db)
      .select()
      .from(runPushRegistration)
      .where(eq(runPushRegistration.runId, run.id));
    expect(row?.pushToken).toBe("8899aabbccddeeff");
    expect(row?.endedAt).toBeNull();
    expect(row?.lastStateKey).toBeNull();
  });

  /** An external, described Run started on a synthetic phone with alerts on. */
  const seedAlertRun = async () => {
    const { run } = await seedRun({ processor: "external" });
    const phoneDevice = await insertWithShortcode(ctx.db, "device", {
      name: "Synthetic Phone",
      platform: "ios",
    });
    const phone = await insertWithShortcode(ctx.db, "deviceInstall", {
      deviceId: phoneDevice.id,
      installationId: `lifecycle-${crypto.randomUUID()}`,
    });
    await getDb(ctx.db)
      .update(runTable)
      .set({ deviceId: phone.id })
      .where(eq(runTable.id, run.id));
    const actor = buildActorContext(ctx.actor.userId, "web", {
      deviceId: phoneDevice.id,
      deviceInstallId: phone.id,
    });
    const runId = parseShortcodeFor("run", run.shortcode);
    await registerPhotoRunNotification(ctx.db, actor, {
      runId,
      deviceToken: "feedfacefeedface0001",
      apnsEnvironment: "development",
      appIdentity: "production",
    });
    return { run, actor, runId };
  };

  it("reopens a completed Run for a new batch with committed work frozen, and refuses a failed one", async () => {
    const { run, codes } = await seedRun({ processor: "external" });
    await getDb(ctx.db)
      .update(photoRunImage)
      .set({ state: "completed" })
      .where(eq(photoRunImage.runId, run.id));
    await getDb(ctx.db)
      .insert(photoGroupProposal)
      .values({
        runId: run.id,
        groupKey: "approved",
        state: "committed",
        productKind: "create",
        productCreate: { name: "Synthetic Approved Item" },
        committedAt: new Date(),
      });
    await getDb(ctx.db)
      .update(runTable)
      .set({ status: "completed", endedAt: new Date() })
      .where(eq(runTable.id, run.id));
    // Restart copies every source image into a new attempt; reopening below
    // must still preserve the original Run's committed work.
    const sourceImages = await getDb(ctx.db)
      .select({
        imageId: photoRunImage.imageId,
        position: photoRunImage.position,
        workKey: photoRunImage.workKey,
        targetFingerprint: photoRunImage.targetFingerprint,
      })
      .from(photoRunImage)
      .where(eq(photoRunImage.runId, run.id))
      .orderBy(photoRunImage.position);
    const restarted = await controlRun(ctx.db, ctx.actor, {
      runPublicId: run.shortcode,
      action: "restart",
    });
    expect(
      "successorRunId" in restarted ? restarted.successorRunId : undefined,
    ).toBeTruthy();
    if (!("successorRunId" in restarted) || !restarted.successorRunId) {
      throw new Error("Expected restart to return successorRunId");
    }
    expect(restarted.successorRunId).not.toBe(run.id);
    const successorId = parseEntityId("run", restarted.successorRunId);
    expect(await readRun(successorId)).toMatchObject({
      predecessorRunId: run.id,
      purpose: "photo_inventory",
      input: run.input,
    });
    const copiedImages = await getDb(ctx.db)
      .select({
        imageId: photoRunImage.imageId,
        position: photoRunImage.position,
        workKey: photoRunImage.workKey,
        targetFingerprint: photoRunImage.targetFingerprint,
        state: photoRunImage.state,
      })
      .from(photoRunImage)
      .where(eq(photoRunImage.runId, successorId))
      .orderBy(photoRunImage.position);
    expect(copiedImages).toEqual(
      sourceImages.map((image) => ({ ...image, state: "pending" })),
    );
    const reopened = await admitPhotoRunBatch(ctx.db, {
      runId: run.shortcode,
      clientBatchId: crypto.randomUUID(),
      imageCount: 1,
    });
    expect(reopened.positionOffset).toBe(codes.length);
    const row = await readRun(run.id);
    expect(row.status).toBe("running");
    expect(row.endedAt).toBeNull();
    const targets = await getDb(ctx.db)
      .select({ state: photoRunImage.state })
      .from(photoRunImage)
      .where(eq(photoRunImage.runId, run.id));
    expect(targets).toEqual(sourceImages.map(() => ({ state: "completed" })));
    expect(
      (await listPhotoGroupProposals(ctx.db, run.shortcode)).proposals.map(
        (group) => group.state,
      ),
    ).toEqual(["committed"]);

    const failed = await seedRun({ processor: "external" });
    await getDb(ctx.db)
      .update(runTable)
      .set({ status: "failed" })
      .where(eq(runTable.id, failed.run.id));
    await expect(
      admitPhotoRunBatch(ctx.db, {
        runId: failed.run.shortcode,
        clientBatchId: crypto.randomUUID(),
        imageCount: 1,
      }),
    ).rejects.toThrow(/is failed and cannot take more photos/);
  });

  it("refuses a Cubby batch once the coordinator is retired but lets an external Run reopen", async () => {
    const cubby = await seedRun({ processor: "cubby" });
    await getDb(ctx.db)
      .update(runTable)
      .set({
        status: "completed",
        retiredAt: new Date(),
        retirementReason: "settled",
      })
      .where(eq(runTable.id, cubby.run.id));
    await expect(
      admitPhotoRunBatch(ctx.db, {
        runId: cubby.run.shortcode,
        clientBatchId: crypto.randomUUID(),
        imageCount: 1,
      }),
    ).rejects.toThrow(/start a new photo import/);

    const external = await seedRun({ processor: "external" });
    await getDb(ctx.db)
      .update(runTable)
      .set({
        status: "completed",
        retiredAt: new Date(),
        retirementReason: "settled",
      })
      .where(eq(runTable.id, external.run.id));
    await admitPhotoRunBatch(ctx.db, {
      runId: external.run.shortcode,
      clientBatchId: crypto.randomUUID(),
      imageCount: 1,
    });
    const row = await readRun(external.run.id);
    expect(row.status).toBe("running");
    expect(row.retiredAt).not.toBeNull();
  });

  it("does not stamp retirement on a Run reopened while its coordinator was disposed", async () => {
    const { run } = await seedRun({ processor: "external" });
    await getDb(ctx.db)
      .update(runTable)
      .set({
        status: "completed",
        updatedAt: new Date(Date.now() - 2 * 86_400_000),
      })
      .where(eq(runTable.id, run.id));
    const page = await retireSettledCoordinatorsPage(
      ctx.db,
      () => ({
        retire: async () => {
          await admitPhotoRunBatch(ctx.db, {
            runId: run.shortcode,
            clientBatchId: crypto.randomUUID(),
            imageCount: 1,
          });
          return { disposed: true };
        },
      }),
      new Date(Date.now() - 86_400_000),
    );
    expect(page.failures).toEqual([]);
    const row = await readRun(run.id);
    expect(row.status).toBe("running");
    expect(row.retiredAt).toBeNull();
  });

  it("keeps a manual start on a chosen-processor Run behind the description barrier", async () => {
    const { run } = await seedRun({ processor: "cubby", describe: "failed" });
    const started = await startPhotoGroupingForActor(
      ctx.db,
      buildActorContext(ctx.actor.userId, "web"),
      ctx.actor.userId,
      run.shortcode,
    );
    expect(started.started).toBe(false);
    expect((await readRun(run.id)).dispatchEventId).toBeNull();
  });

  it("refuses a guarded dispatch while a pending description is still in flight", async () => {
    const { run } = await seedRun({ processor: "cubby", describe: "pending" });
    const judged = storedPhotoRunInput.parse((await readRun(run.id)).input);
    if (!judged) throw new Error("fixture: photo input missing");
    expect(
      await startGuardedPhotoCoordinator(ctx.db, {
        publicId: run.shortcode,
        actorUserId: ctx.actor.userId,
        expectedInput: judged,
      }),
    ).toBeNull();
    expect((await readRun(run.id)).dispatchEventId).toBeNull();
  });

  it("scrubs the push token from a registration failure's whole error chain", async () => {
    const { run } = await seedRun({ processor: "external" });
    // The Run names an install with no Device row, so the registration
    // insert fails its foreign key with the token among its parameters.
    const ghost = parseEntityId("deviceInstall", crypto.randomUUID());
    await getDb(ctx.db)
      .update(runTable)
      .set({ deviceId: ghost })
      .where(eq(runTable.id, run.id));
    const token = "c0ffee00c0ffee00c0ffee00";
    const failure = await registerPhotoRunNotification(
      ctx.db,
      buildActorContext(ctx.actor.userId, "web", { deviceInstallId: ghost }),
      {
        runId: parseShortcodeFor("run", run.shortcode),
        deviceToken: token,
        apnsEnvironment: "development",
        appIdentity: "production",
      },
    ).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(Error);
    const chain: string[] = [];
    for (let link: unknown = failure; link instanceof Error; link = link.cause)
      chain.push(
        link.message,
        link.stack ?? "",
        JSON.stringify("params" in link ? link.params : null),
      );
    expect(chain.join("\n")).not.toContain(token);
    expect(chain.join("\n")).toContain("[push-token]");
  });

  it("never repeats a sent alert on same-token re-registration or overlapping advances", async () => {
    const { run, actor, runId } = await seedAlertRun();
    const credentials = await syntheticCredentials();
    let sends = 0;
    const transport: ApnsTransport = async () => {
      sends += 1;
      return { status: 200, reason: null };
    };
    const lifecycle = (await readPhotoRunSnapshot(ctx.db, run.shortcode))
      .lifecycle;
    await Promise.all([
      pushPhotoRunRegistrations(
        ctx.db,
        run.id,
        run.shortcode,
        lifecycle,
        transport,
        credentials,
      ),
      pushPhotoRunRegistrations(
        ctx.db,
        run.id,
        run.shortcode,
        lifecycle,
        transport,
        credentials,
      ),
    ]);
    expect(sends).toBe(1);
    await registerPhotoRunNotification(ctx.db, actor, {
      runId,
      deviceToken: "feedfacefeedface0001",
      apnsEnvironment: "development",
      appIdentity: "production",
    });
    await pushPhotoRunRegistrations(
      ctx.db,
      run.id,
      run.shortcode,
      lifecycle,
      transport,
      credentials,
    );
    expect(sends).toBe(1);
  });

  const cloudImageJobWakes = () =>
    backgroundQueue.messages.filter(
      (message) => "kind" in message && message.kind === "cloud_image_jobs",
    );

  it("wakes cloud_image_jobs once per finalized batch and stays idempotent on replay", async () => {
    await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Finalize Wake Member",
      kind: "member" as const,
      userId: ctx.actor.userId,
    });
    const clientBatchId = crypto.randomUUID();
    const run = await startPhotoInventoryRun(ctx.db, {
      actorUserId: ctx.actor.userId,
      grouping: { processor: "external", clientBatchId, imageCount: 3 },
    });
    const staged = await Promise.all(
      ["a", "b", "c"].map(async (seed, position) => {
        const sha256 = seed.repeat(64);
        const row = await createImageFixture(
          ctx.db,
          `lifecycle-wake-finalize-${seed}`,
          {
            status: "PENDING",
            size: 16,
            sha256,
            width: 16,
            height: 16,
            renderStatus: null,
            storageStatus: "unverified",
            verifiedAt: new Date(),
          },
        );
        return { row, sha256, position };
      }),
    );
    const indexByKey = new Map(
      staged.map((item, index) => [item.row.key, index]),
    );
    const ports = {
      ...productionPhotoImportCommitPorts,
      getObject: async (key: string) => {
        const bytes = new Uint8Array(16);
        const index = indexByKey.get(key);
        if (index === undefined)
          throw new Error(`Unexpected staged key ${key}`);
        bytes[0] = index;
        return new Response(bytes);
      },
      upload: async () => {},
      deleteObject: async () => {},
      inspect: async (bytes: Uint8Array) => {
        const entry = staged[bytes[0] ?? 0];
        if (!entry) throw new Error("unexpected inspect call");
        return {
          contentType: "image/png",
          width: 16,
          height: 16,
          detectedContentType: "image/png",
          sha256: entry.sha256,
          renderStatus: "verified" as const,
          storageStatus: "available" as const,
          verifiedAt: new Date(),
        };
      },
    };
    const imagesInput = staged.map((item) => ({
      imageId: item.row.shortcode,
      position: item.position,
      sha256: item.sha256,
      width: 16,
      height: 16,
    }));

    backgroundQueue.messages.length = 0;
    const finalized = await finalizePhotoRun(
      ctx.db,
      { runId: run.publicId, clientBatchId, images: imagesInput },
      ctx.actor,
      ports,
    );
    expect(finalized.finalized).toHaveLength(3);
    expect(cloudImageJobWakes()).toEqual([
      { version: 4, kind: "cloud_image_jobs" },
    ]);

    const jobsAfterFirst = await getDb(ctx.db)
      .select({ id: imageProcessingJob.id })
      .from(imageProcessingJob)
      .where(eq(imageProcessingJob.runId, run.id));
    expect(jobsAfterFirst).toHaveLength(9);

    // Replaying while cloud jobs are still due wakes once without duplicating jobs.
    backgroundQueue.messages.length = 0;
    const replayDue = await finalizePhotoRun(
      ctx.db,
      { runId: run.publicId, clientBatchId, images: imagesInput },
      ctx.actor,
      ports,
    );
    expect(replayDue.finalized).toEqual([]);
    expect(replayDue.alreadyFinalized).toHaveLength(3);
    expect(cloudImageJobWakes()).toHaveLength(1);
    const jobsAfterReplay = await getDb(ctx.db)
      .select({ id: imageProcessingJob.id })
      .from(imageProcessingJob)
      .where(eq(imageProcessingJob.runId, run.id));
    expect(new Set(jobsAfterReplay.map(({ id }) => id))).toEqual(
      new Set(jobsAfterFirst.map(({ id }) => id)),
    );

    // Replaying once cloud jobs are settled emits no redundant wake.
    await getDb(ctx.db)
      .update(imageProcessingJob)
      .set({ state: "ready" })
      .where(
        and(
          eq(imageProcessingJob.runId, run.id),
          eq(imageProcessingJob.lane, "cloud"),
        ),
      );
    backgroundQueue.messages.length = 0;
    await finalizePhotoRun(
      ctx.db,
      { runId: run.publicId, clientBatchId, images: imagesInput },
      ctx.actor,
      ports,
    );
    expect(cloudImageJobWakes()).toEqual([]);
  });

  const markUploaded = async (codes: readonly string[], startDigit: number) => {
    const updated = [];
    for (const [index, code] of codes.entries()) {
      const [row] = await getDb(ctx.db)
        .update(image)
        .set({
          status: "UPLOADED",
          sha256: `${index + startDigit}`.repeat(64),
        })
        .where(eq(image.shortcode, code))
        .returning({ id: image.id, shortcode: image.shortcode });
      updated.push(row!);
    }
    return updated;
  };

  it("drops cloud_image_jobs wakes on rollback and coalesces repeated wakes per commit or scope", async () => {
    const { run, codes } = await seedRun({
      processor: "external",
      images: 2,
      describe: "none",
    });
    await markUploaded(codes, 1);

    backgroundQueue.messages.length = 0;
    await expect(
      withTransactionDatabase(ctx.db, async (txDb) => {
        await schedulePhotoRunImageProcessing(txDb, run.id, codes);
        expect(cloudImageJobWakes()).toEqual([]);
        throw new Error("synthetic rollback");
      }),
    ).rejects.toThrow("synthetic rollback");
    expect(cloudImageJobWakes()).toEqual([]);

    await withTransactionDatabase(ctx.db, async (txDb) => {
      await schedulePhotoRunImageProcessing(txDb, run.id, codes);
      await wakeCloudImageJobsAfterCommit(txDb);
      await wakeCloudImageJobsAfterCommit(txDb);
      expect(cloudImageJobWakes()).toEqual([]);
    });
    expect(cloudImageJobWakes()).toEqual([
      { version: 4, kind: "cloud_image_jobs" },
    ]);

    backgroundQueue.messages.length = 0;
    await withAfterCommitScope(async () => {
      await wakeCloudImageJobsAfterCommit(ctx.db);
      await wakeCloudImageJobsAfterCommit(ctx.db);
      expect(cloudImageJobWakes()).toEqual([]);
    });
    expect(cloudImageJobWakes()).toEqual([
      { version: 4, kind: "cloud_image_jobs" },
    ]);
  });

  it("wakes cloud_image_jobs once when advancePhotoRun or job completion repairs unscheduled photos", async () => {
    const repairRun = await seedRun({
      processor: "external",
      images: 2,
      describe: "none",
    });
    await markUploaded(repairRun.codes, 4);
    backgroundQueue.messages.length = 0;
    await advancePhotoRun(ctx.db, repairRun.run.shortcode);
    expect(cloudImageJobWakes()).toEqual([
      { version: 4, kind: "cloud_image_jobs" },
    ]);

    // Sibling repair path: completing one photo's description triggers
    // `schedulePhotoRunDescriptionsForAdvance` for an unscheduled sibling.
    const siblingRun = await seedRun({
      processor: "external",
      images: 2,
      describe: "none",
    });
    const shaA = "7".repeat(64);
    const shaB = "8".repeat(64);
    const [photoA, photoB] = await Promise.all(
      [
        [siblingRun.codes[0]!, shaA],
        [siblingRun.codes[1]!, shaB],
      ].map(async ([code, sha256]) => {
        const [updated] = await getDb(ctx.db)
          .update(image)
          .set({ status: "UPLOADED", sha256 })
          .where(eq(image.shortcode, code!))
          .returning({ id: image.id, shortcode: image.shortcode });
        return updated!;
      }),
    );
    if (!photoA || !photoB)
      throw new Error("fixture: expected two sibling photos");
    const [jobA] = await insertEntityFixtures(
      ctx.db,
      imageProcessingJob,
      "imageJob",
      [
        {
          lane: "cloud",
          shortcode: generateShortcode("imageJob"),
          imageId: parseEntityId("image", photoA.id),
          kind: "describe_image",
          state: "pending",
          sourceContentHash: shaA,
          processorRevision: IMAGE_DESCRIPTION_PROCESSOR_REVISION,
          runId: siblingRun.run.id,
        },
      ],
    );
    const claimed = await claimImageProcessingJob(ctx.db, {
      jobId: parseEntityId("imageJob", jobA!.id),
      kinds: ["describe_image"],
      leaseMs: 60_000,
    });
    if (!claimed) throw new Error("fixture: expected claim on photo A");

    backgroundQueue.messages.length = 0;
    const completed = await completeImageProcessingJob(ctx.db, {
      result: {
        jobId: claimed.id,
        attemptId: claimed.attemptId,
        completedAt: new Date().toISOString(),
        outcome: {
          kind: "describe_image",
          status: "completed",
          description: {
            description: "Synthetic sibling item",
            claims: [],
            cutoutEligibility: "eligible",
          },
          runtime: { platform: "cloud", model: "synthetic" },
        },
      },
    });
    expect(completed.adopted).toBe(true);
    const siblingJobs = await getDb(ctx.db)
      .select({ kind: imageProcessingJob.kind })
      .from(imageProcessingJob)
      .where(eq(imageProcessingJob.imageId, parseEntityId("image", photoB.id)));
    expect(siblingJobs.map((row) => row.kind).sort()).toEqual([
      "describe_image",
      "identify_image",
      "subject_lift",
    ]);
    expect(cloudImageJobWakes()).toEqual([
      { version: 4, kind: "cloud_image_jobs" },
    ]);
  });

  it("wakes existing due cloud work as a seal safety net without waking settled or rolled-back seals", async () => {
    // Existing due work (simulating a missed finalize wake) gets one wake on seal.
    const dueRun = await seedRun({
      processor: "external",
      open: true,
      images: 2,
      describe: "pending",
    });
    backgroundQueue.messages.length = 0;
    await sealPhotoRunBatch(ctx.db, {
      runId: dueRun.run.shortcode,
      clientBatchId: dueRun.batch.clientBatchId,
    });
    expect(cloudImageJobWakes()).toEqual([
      { version: 4, kind: "cloud_image_jobs" },
    ]);

    // Repair + seal emits only one wake, never two.
    const unscheduledRun = await seedRun({
      processor: "external",
      open: true,
      images: 2,
      describe: "none",
    });
    await markUploaded(unscheduledRun.codes, 5);
    backgroundQueue.messages.length = 0;
    await sealPhotoRunBatch(ctx.db, {
      runId: unscheduledRun.run.shortcode,
      clientBatchId: unscheduledRun.batch.clientBatchId,
    });
    expect(cloudImageJobWakes()).toEqual([
      { version: 4, kind: "cloud_image_jobs" },
    ]);

    // Already-ready cloud work emits no wake on seal.
    const readyRun = await seedRun({
      processor: "external",
      open: true,
      images: 2,
      describe: "ready",
    });
    backgroundQueue.messages.length = 0;
    await sealPhotoRunBatch(ctx.db, {
      runId: readyRun.run.shortcode,
      clientBatchId: readyRun.batch.clientBatchId,
    });
    expect(cloudImageJobWakes()).toEqual([]);

    // Actively leased cloud work emits no wake on seal.
    const leasedRun = await seedRun({
      processor: "external",
      open: true,
      images: 1,
      describe: "pending",
    });
    await getDb(ctx.db)
      .update(imageProcessingJob)
      .set({ leaseUntil: new Date(Date.now() + 60_000) })
      .where(eq(imageProcessingJob.runId, leasedRun.run.id));
    backgroundQueue.messages.length = 0;
    await sealPhotoRunBatch(ctx.db, {
      runId: leasedRun.run.shortcode,
      clientBatchId: leasedRun.batch.clientBatchId,
    });
    expect(cloudImageJobWakes()).toEqual([]);

    // A rolled-back seal emits no wake.
    const rollbackRun = await seedRun({
      processor: "external",
      open: true,
      images: 1,
      describe: "pending",
    });
    backgroundQueue.messages.length = 0;
    await expect(
      withTransactionDatabase(ctx.db, async (txDb) => {
        await sealPhotoRunBatch(txDb, {
          runId: rollbackRun.run.shortcode,
          clientBatchId: rollbackRun.batch.clientBatchId,
        });
        expect(cloudImageJobWakes()).toEqual([]);
        throw new Error("synthetic seal rollback");
      }),
    ).rejects.toThrow("synthetic seal rollback");
    expect(cloudImageJobWakes()).toEqual([]);
  });

  it("ignores soft-deleted running Runs in advancePhotoRunsForImageWithRepair", async () => {
    const seeded = await seedRun({
      processor: "cubby",
      open: false,
      images: 1,
      describe: "ready",
    });
    await getDb(ctx.db)
      .update(runTable)
      .set({ deletedAt: new Date() })
      .where(eq(runTable.id, seeded.run.id));

    const [runImg] = await getDb(ctx.db)
      .select({ imageId: photoRunImage.imageId })
      .from(photoRunImage)
      .where(eq(photoRunImage.runId, seeded.run.id))
      .limit(1);

    let repaired = 0;
    await advancePhotoRunsForImageWithRepair(
      ctx.db,
      runImg!.imageId,
      async () => {
        repaired += 1;
      },
    );
    expect(repaired).toBe(0);
    const [after] = await getDb(ctx.db)
      .select({ dispatchEventId: runTable.dispatchEventId })
      .from(runTable)
      .where(eq(runTable.id, seeded.run.id));
    expect(after?.dispatchEventId).toBeNull();
  });

  it("checks hosted photo grouping on the active transaction client instead of outer db", async () => {
    await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Synthetic Tx Guard Member",
      kind: "member" as const,
      userId: ctx.actor.userId,
    });
    await ensurePurchaseAgentOAuthClient(ctx.db);
    await getDb(ctx.db)
      .insert(oauthRefreshToken)
      .values({
        id: crypto.randomUUID(),
        token: "synthetic-token-hash",
        clientId: PURCHASE_AGENT_OAUTH_CLIENT_ID,
        userId: ctx.actor.userId,
        scopes: ["mcp"],
        expiresAt: new Date(Date.now() + 3600_000),
      });

    // Guard the outer db handle while its transaction is active: any query
    // issued on the outer db instead of databaseForTransaction(tx) fails.
    const rawDb = getDb(ctx.db);
    const origTransaction = rawDb.transaction.bind(rawDb);
    const origExecute = rawDb.execute.bind(rawDb);
    const origSelect = rawDb.select.bind(rawDb);
    let inTx = false;
    rawDb.transaction = (async (
      ...args: Parameters<typeof rawDb.transaction>
    ) => {
      inTx = true;
      try {
        return await origTransaction(...args);
      } finally {
        inTx = false;
      }
    }) as typeof rawDb.transaction;
    rawDb.execute = ((...args: Parameters<typeof rawDb.execute>) => {
      if (inTx) throw new Error("outer db.execute called inside transaction");
      return origExecute(...args);
    }) as typeof rawDb.execute;
    rawDb.select = ((...args: Parameters<typeof rawDb.select>) => {
      if (inTx) throw new Error("outer db.select called inside transaction");
      return origSelect(...args);
    }) as typeof rawDb.select;

    try {
      const started = await startPhotoInventoryRun(ctx.db, {
        actorUserId: ctx.actor.userId,
        memberUpload: true,
        grouping: {
          clientBatchId: crypto.randomUUID(),
          processor: "cubby",
          imageCount: 1,
        },
      });
      expect(started.publicId).toMatch(/^RUN-/);
    } finally {
      rawDb.transaction = origTransaction;
      rawDb.execute = origExecute;
      rawDb.select = origSelect;
    }
  });
});
