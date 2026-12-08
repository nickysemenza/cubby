import { parseEntityId } from "@cubby/schemas/identifiers";
import { askState } from "@cubby/schemas/kernel/machinery";
import { and, eq, sql } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { afterEach, describe, expect, it, vi } from "vitest";

import { getDb } from "~/server/db/helpers/core";
import { answer, ask } from "~/server/db/kernel-schema";
import {
  aiAnalysis,
  aiUsage,
  imageProcessingEvent,
  imageProcessingJob,
} from "~/server/db/schema";
import {
  imageLiftAsk,
  imageProcessAsk,
} from "~/server/domains/image-processing/module";
import { syntheticImageProviders } from "~/server/domains/image-processing/repo/image-pipeline.fixtures";
import {
  claimImageProcessingJob,
  completeImageProcessingJob,
  recordCloudImageProviderRequest,
} from "~/server/domains/image-processing/repo/image-processing";
import { deferImageProcessingJob } from "~/server/domains/image-processing/repo/image-processing-history";
import {
  CLOUD_IMAGE_ATTEMPT_STARTED_EVENT,
  cloudImageAttemptStartedKey,
} from "~/server/domains/image-processing/repo/processor-policy";
import { dispatchImageProcessingWakeup } from "~/server/domains/image-processing/service/dispatch";
import {
  associateImagesWithProduct,
  createUploadedImageRecord,
} from "~/server/domains/image/repo/image";
import * as descriptions from "~/server/domains/image/service/image-description.service";
import * as identification from "~/server/domains/image/service/image-identification.service";
import { readBackgroundWork } from "~/server/domains/work/repo/background-work-read";
import {
  activateExternalAsk,
  expireAsks,
  markExternalAskSent,
  settleAskOutcome,
  runQueuedAsks,
} from "~/server/kernel/ask";
import { readAskRetryWork } from "~/server/kernel/ask-gap";
import { claimAsks } from "~/server/kernel/claim";
import { HouseholdWriteBusyError } from "~/server/kernel/gate";
import { productionKernel } from "~/server/kernel/kernel";
import {
  createProductIdentityFixture,
  makeProductInput,
} from "~/server/testing/repo.fixtures";
import { recordWorkflowSend } from "~/server/workflows/runs/execution";

describe("work admitted by a verified image upload", () => {
  const ctx = withTestDb();
  const hash = "b".repeat(64);
  afterEach(() => vi.restoreAllMocks());

  async function upload() {
    const uploaded = await createUploadedImageRecord(ctx.db, {
      key: `tests/${crypto.randomUUID()}.jpg`,
      filename: "sample.jpg",
      contentType: "image/jpeg",
      size: 512,
      sha256: hash,
    });
    const product = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({ name: "Synthetic pipeline item" }),
      ctx.actor,
    );
    await associateImagesWithProduct(ctx.db, product.entityId, [
      uploaded.shortcode,
    ]);
    return parseEntityId("image", uploaded.id);
  }

  async function drain() {
    const { registry } = await productionKernel();
    for (let i = 0; i < 15; i++)
      if (!(await runQueuedAsks(ctx.db, registry, 4))) break;
  }

  const jobs = (id: Awaited<ReturnType<typeof upload>>) =>
    getDb(ctx.db)
      .select()
      .from(imageProcessingJob)
      .where(eq(imageProcessingJob.imageId, id));

  it("drains cloud work while cutouts wait for a device", async () => {
    const ports = syntheticImageProviders(hash);
    const id = await upload();
    const { registry } = await productionKernel();
    expect(await runQueuedAsks(ctx.db, registry, 1)).toBe(1);
    expect(
      (await jobs(id)).find((job) => job.kind === "subject_lift"),
    ).toMatchObject({ askId: null, state: "pending" });
    await drain();
    expect(
      (await jobs(id)).map(({ kind, state, lastError }) => ({
        kind,
        state,
        lastError,
      })),
    ).toEqual(
      expect.arrayContaining([
        { kind: "identify_image", state: "ready", lastError: null },
        { kind: "describe_image", state: "ready", lastError: null },
        {
          kind: "subject_lift",
          state: "pending",
          lastError: null,
        },
      ]),
    );
    const work = await readBackgroundWork(ctx.db, ctx.actor, { summary: true });
    expect(work.imagesWaitingForDevice).toBe(1);
    expect(work.groups.map((group) => group.label)).not.toContain(
      "an Apple image result",
    );
    expect(ports.describeImage.mock.calls[0]?.[1].funding).toBe(
      "openai_credit",
    );
  });

  it.each(["apple_device", "subscriber_credit", "openai_credit"] as const)(
    "offers an automatic retry when a lapsed %s description may have spent credit",
    async (route) => {
      syntheticImageProviders(hash);
      const id = await upload();
      const { registry } = await productionKernel();
      const claims = await claimAsks(ctx.db, [imageProcessAsk], 2);
      expect(new Set(claims.map((claim) => claim.token)).size).toBe(2);
      const entry = (await jobs(id)).find(
        (job) => job.kind === "describe_image",
      );
      const claim = claims.find((candidate) => candidate.id === entry?.askId);
      if (!claim) throw new Error("Missing description claim");
      expect(await activateExternalAsk(ctx.db, claim, "kernel")).toBe(true);
      await markExternalAskSent(ctx.db, claim, route);
      // Retained sends can carry an old credit pin.
      await getDb(ctx.db).execute(
        sql`UPDATE "Ask" SET "includedRoute"=${route} WHERE id=${claim.id}::uuid`,
      );
      await getDb(ctx.db).execute(
        sql`UPDATE "Ask" SET "claimDeadline" = now() - interval '1 second' WHERE feature = 'image.process'`,
      );
      await expireAsks(ctx.db, registry);
      await getDb(ctx.db).execute(
        sql`UPDATE "Ask" SET "availableAt"=now() WHERE id=${claim.id}::uuid`,
      );
      await drain();
      const [held] = await getDb(ctx.db)
        .select()
        .from(ask)
        .where(eq(ask.id, claim.id));
      expect(held).toMatchObject({
        state: "unknown",
        includedRoute: null,
        cancelledAt: null,
        attempts: route === "apple_device" ? 1 : 0,
      });
      expect((await jobs(id)).find((job) => job.id === entry?.id)?.state).toBe(
        "pending",
      );
      expect(
        await getDb(ctx.db)
          .select()
          .from(answer)
          .where(eq(answer.askId, claim.id)),
      ).toHaveLength(0);
      const disposition = await readAskRetryWork(ctx.db, registry, undefined);
      expect(disposition.automatic).toContainEqual(
        expect.objectContaining({ feature: imageProcessAsk.feature }),
      );
      await settleAskOutcome(
        ctx.db,
        registry,
        held!.inputHash,
        "retry",
        "system",
      );
      await drain();
      const [settled] = await getDb(ctx.db)
        .select()
        .from(ask)
        .where(eq(ask.id, claim.id));
      expect(settled).toMatchObject({
        state: "answered",
        attempts: held!.maxAttempts - 1,
      });
      const analyses = await getDb(ctx.db)
        .select()
        .from(aiAnalysis)
        .where(eq(aiAnalysis.entityId, id));
      expect(
        analyses.filter((row) => row.feature === "image-description"),
      ).toHaveLength(1);
    },
  );

  it("releases a provably unsent lapsed cloud image attempt without spending an attempt or failure", async () => {
    syntheticImageProviders(hash);
    const id = await upload();
    const { registry } = await productionKernel();
    const claims = await claimAsks(ctx.db, [imageProcessAsk], 2);
    const entry = (await jobs(id)).find((job) => job.kind === "describe_image");
    const runnerClaim = claims.find(
      (candidate) => candidate.id === entry?.askId,
    );
    if (!entry || !runnerClaim) throw new Error("Missing description job");

    const claimed = await claimImageProcessingJob(ctx.db, {
      kinds: ["describe_image"],
      jobId: parseEntityId("imageJob", entry.id),
      leaseMs: 60_000,
      runnerClaim,
    });
    expect(claimed).not.toBeNull();
    // Simulate Ask marked sent before worker died, with NO provider request marker and NO AiUsage.
    await markExternalAskSent(
      ctx.db,
      { id: claimed!.id, token: claimed!.attemptId },
      null,
    );
    await getDb(ctx.db).execute(
      sql`UPDATE "Ask" SET "claimDeadline" = now() - interval '1 second' WHERE id = ${claimed!.id}::uuid`,
    );

    expect(await expireAsks(ctx.db, registry)).toBe(true);

    const [releasedAsk] = await getDb(ctx.db)
      .select()
      .from(ask)
      .where(eq(ask.id, claimed!.id));
    expect(releasedAsk).toMatchObject({
      state: "queued",
      attempts: 0,
      claimToken: null,
      claimDeadline: null,
    });
    const [releasedJob] = await getDb(ctx.db)
      .select()
      .from(imageProcessingJob)
      .where(eq(imageProcessingJob.id, entry.id));
    expect(releasedJob).toMatchObject({
      state: "pending",
      leaseUntil: null,
      failures: 0,
    });
    const events = await getDb(ctx.db)
      .select({ event: imageProcessingEvent.event })
      .from(imageProcessingEvent)
      .where(eq(imageProcessingEvent.jobId, entry.id));
    expect(events.map((row) => row.event)).toEqual(
      expect.arrayContaining([
        CLOUD_IMAGE_ATTEMPT_STARTED_EVENT,
        "dispatch.released",
      ]),
    );
  });

  it("keeps a sent cloud image attempt unknown when provider request or usage evidence exists, and keeps pre-protocol or device attempts unknown", async () => {
    syntheticImageProviders(hash);
    const { registry } = await productionKernel();

    // Case A: provider request marker written -> stays unknown at expiry.
    const sentId = await upload();
    const sentClaims = await claimAsks(ctx.db, [imageProcessAsk], 2);
    const sentJob = (await jobs(sentId)).find(
      (job) => job.kind === "describe_image",
    )!;
    const sentRunnerClaim = sentClaims.find((c) => c.id === sentJob.askId)!;
    const sentClaimed = await claimImageProcessingJob(ctx.db, {
      kinds: ["describe_image"],
      jobId: parseEntityId("imageJob", sentJob.id),
      leaseMs: 60_000,
      runnerClaim: sentRunnerClaim,
    });
    expect(sentClaimed).not.toBeNull();
    await markExternalAskSent(
      ctx.db,
      { id: sentClaimed!.id, token: sentClaimed!.attemptId },
      null,
    );
    await recordCloudImageProviderRequest(ctx.db, {
      receiptId: sentClaimed!.receiptId,
      attemptId: sentClaimed!.attemptId,
      provider: "openai",
    });
    await getDb(ctx.db).execute(
      sql`UPDATE "Ask" SET "claimDeadline" = now() - interval '1 second' WHERE id = ${sentClaimed!.id}::uuid`,
    );
    await expireAsks(ctx.db, registry);
    expect(
      (
        await getDb(ctx.db)
          .select()
          .from(ask)
          .where(eq(ask.id, sentClaimed!.id))
      )[0]?.state,
    ).toBe("unknown");

    // Case B: AiUsage row exists for that attempt token (even without request marker) -> stays unknown.
    const usageId = await upload();
    const usageClaims = await claimAsks(ctx.db, [imageProcessAsk], 2);
    const usageJob = (await jobs(usageId)).find(
      (job) => job.kind === "describe_image",
    )!;
    const usageRunnerClaim = usageClaims.find((c) => c.id === usageJob.askId)!;
    const usageClaimed = await claimImageProcessingJob(ctx.db, {
      kinds: ["describe_image"],
      jobId: parseEntityId("imageJob", usageJob.id),
      leaseMs: 60_000,
      runnerClaim: usageRunnerClaim,
    });
    expect(usageClaimed).not.toBeNull();
    await markExternalAskSent(
      ctx.db,
      { id: usageClaimed!.id, token: usageClaimed!.attemptId },
      null,
    );
    await getDb(ctx.db).insert(aiUsage).values({
      jobKind: "image_processing_attempt",
      jobId: usageClaimed!.attemptId,
      feature: "image-description",
      provider: "openai",
      model: "gpt-6-luna",
      operation: "describeImage",
      durationMs: 12,
      standardCost: 0.01,
      chargedCost: 0.01,
    });
    await getDb(ctx.db).execute(
      sql`UPDATE "Ask" SET "claimDeadline" = now() - interval '1 second' WHERE id = ${usageClaimed!.id}::uuid`,
    );
    await expireAsks(ctx.db, registry);
    expect(
      (
        await getDb(ctx.db)
          .select()
          .from(ask)
          .where(eq(ask.id, usageClaimed!.id))
      )[0]?.state,
    ).toBe("unknown");

    // Case C: pre-protocol attempt (no cloud.attempt.started record) -> stays unknown.
    const preId = await upload();
    const preClaims = await claimAsks(ctx.db, [imageProcessAsk], 2);
    const preJob = (await jobs(preId)).find(
      (job) => job.kind === "describe_image",
    )!;
    const preRunnerClaim = preClaims.find((c) => c.id === preJob.askId)!;
    expect(await activateExternalAsk(ctx.db, preRunnerClaim, "kernel")).toBe(
      true,
    );
    await markExternalAskSent(ctx.db, preRunnerClaim, null);
    await getDb(ctx.db)
      .update(imageProcessingJob)
      .set({
        attemptId: preRunnerClaim.token,
        leaseUntil: new Date(Date.now() + 60_000),
      })
      .where(eq(imageProcessingJob.id, preJob.id));
    await getDb(ctx.db).execute(
      sql`UPDATE "Ask" SET "claimDeadline" = now() - interval '1 second' WHERE id = ${preRunnerClaim.id}::uuid`,
    );
    await expireAsks(ctx.db, registry);
    expect(
      (
        await getDb(ctx.db)
          .select()
          .from(ask)
          .where(eq(ask.id, preRunnerClaim.id))
      )[0]?.state,
    ).toBe("unknown");

    // Case D: device Ask (`image.device`) is explicitly excluded even if a start event existed.
    const deviceId = await upload();
    const deviceJob = (await jobs(deviceId)).find(
      (job) => job.kind === "subject_lift",
    )!;
    const deviceClaim = await claimImageProcessingJob(ctx.db, {
      kinds: ["subject_lift"],
      jobId: parseEntityId("imageJob", deviceJob.id),
      leaseMs: 60_000,
      processorRevisions: [deviceJob.processorRevision],
    });
    expect(deviceClaim).not.toBeNull();
    await markExternalAskSent(
      ctx.db,
      { id: deviceClaim!.id, token: deviceClaim!.attemptId },
      null,
    );
    await getDb(ctx.db)
      .insert(imageProcessingEvent)
      .values({
        jobId: deviceJob.id,
        eventKey: cloudImageAttemptStartedKey(deviceClaim!.attemptId),
        event: CLOUD_IMAGE_ATTEMPT_STARTED_EVENT,
        level: "info",
        source: "device",
        details: { attemptId: deviceClaim!.attemptId },
      });
    await getDb(ctx.db).execute(
      sql`UPDATE "Ask" SET "claimDeadline" = now() - interval '1 second' WHERE id = ${deviceClaim!.id}::uuid`,
    );
    await expireAsks(ctx.db, registry);
    expect(
      (
        await getDb(ctx.db)
          .select()
          .from(ask)
          .where(eq(ask.id, deviceClaim!.id))
      )[0],
    ).toMatchObject({
      feature: imageLiftAsk.feature,
      state: "unknown",
    });
  });

  it("never releases a cloud attempt after a provider call returned (partial identification or post-result adoption failure)", async () => {
    syntheticImageProviders(hash);
    const id = await upload();
    const claims = await claimAsks(ctx.db, [imageProcessAsk], 2);
    const descJob = (await jobs(id)).find(
      (job) => job.kind === "describe_image",
    )!;
    const identJob = (await jobs(id)).find(
      (job) => job.kind === "identify_image",
    )!;
    const descClaim = claims.find((c) => c.id === descJob.askId)!;
    const identClaim = claims.find((c) => c.id === identJob.askId)!;

    // Partly successful multi-call identification: first provider call returned, second threw quota/402.
    vi.spyOn(identification, "identifyOriginalImage").mockImplementationOnce(
      async (_db, input) => {
        await recordWorkflowSend();
        input.onProviderResult?.();
        throw Object.assign(new Error("Synthetic second-call quota error"), {
          status: 402,
        });
      },
    );
    expect(
      await dispatchImageProcessingWakeup(
        ctx.db,
        parseEntityId("imageJob", identJob.id),
        { runnerClaim: identClaim },
      ),
    ).toBe("failed");
    expect(
      (
        await getDb(ctx.db).select().from(ask).where(eq(ask.id, identClaim.id))
      )[0]?.state,
    ).toBe(askState.enum.sent);

    // Paid description returned, then adoption (`completeImageProcessingJob`) failed.
    vi.spyOn(descriptions, "describeOriginalImage").mockImplementationOnce(
      async (_db, input) => {
        await recordWorkflowSend();
        input.onProviderResult?.();
        throw new Error("Synthetic post-result adoption failure");
      },
    );
    expect(
      await dispatchImageProcessingWakeup(
        ctx.db,
        parseEntityId("imageJob", descJob.id),
        { runnerClaim: descClaim },
      ),
    ).toBe("failed");
    expect(
      (
        await getDb(ctx.db).select().from(ask).where(eq(ask.id, descClaim.id))
      )[0]?.state,
    ).toBe(askState.enum.sent);
  });

  it("turns provider quota/credit refusal on image dispatch into a funding wait and survives transient gate errors", async () => {
    syntheticImageProviders(hash);
    const id = await upload();
    const claims = await claimAsks(ctx.db, [imageProcessAsk], 2);
    const descJob = (await jobs(id)).find(
      (job) => job.kind === "describe_image",
    )!;
    const descClaim = claims.find((c) => c.id === descJob.askId)!;

    // Provider quota refusal before any call returns becomes a funding wait (0 attempts, 0 failures).
    vi.spyOn(descriptions, "describeOriginalImage").mockImplementationOnce(
      async () => {
        await recordWorkflowSend();
        throw Object.assign(
          new Error(
            'OpenAI API error (429): {"error":{"type":"insufficient_quota","code":"insufficient_quota","message":"You exceeded your current quota"}}',
          ),
          { status: 429 },
        );
      },
    );
    expect(
      await dispatchImageProcessingWakeup(
        ctx.db,
        parseEntityId("imageJob", descJob.id),
        { runnerClaim: descClaim },
      ),
    ).toBe("deferred");

    const [waitingJob] = await getDb(ctx.db)
      .select()
      .from(imageProcessingJob)
      .where(eq(imageProcessingJob.id, descJob.id));
    expect(waitingJob).toMatchObject({
      state: "pending",
      waitReason: "ai_funding_window",
      leaseUntil: null,
      failures: 0,
    });
    const [waitingAsk] = await getDb(ctx.db)
      .select()
      .from(ask)
      .where(eq(ask.id, descClaim.id));
    expect(waitingAsk).toMatchObject({
      state: "queued",
      waitCause: "funding",
      attempts: 0,
    });

    // Failure settlement survives a transient HouseholdWriteBusyError.
    const id2 = await upload();
    const claims2 = await claimAsks(ctx.db, [imageProcessAsk], 2);
    const job2 = (await jobs(id2)).find(
      (job) => job.kind === "describe_image",
    )!;
    const claim2 = claims2.find((c) => c.id === job2.askId)!;
    const claimed2 = await claimImageProcessingJob(ctx.db, {
      kinds: ["describe_image"],
      jobId: parseEntityId("imageJob", job2.id),
      leaseMs: 60_000,
      runnerClaim: claim2,
    });
    expect(claimed2).not.toBeNull();
    const originalExecute = getDb(ctx.db).execute.bind(getDb(ctx.db));
    let injected = false;
    const txSpy = vi
      .spyOn(getDb(ctx.db), "transaction")
      .mockImplementationOnce(async () => {
        injected = true;
        throw new HouseholdWriteBusyError();
      });
    try {
      expect(
        await deferImageProcessingJob(ctx.db, {
          jobId: claimed2!.id,
          attemptId: claimed2!.attemptId,
          until: new Date(Date.now() + 60_000),
          reason: "Synthetic transient gate retry",
          waitReason: "ai_funding_window",
          wakeVersion: claimed2!.askWakeVersion,
        }),
      ).toBe(true);
    } finally {
      txSpy.mockRestore();
      void originalExecute;
      void completeImageProcessingJob;
      void and;
    }
    expect(injected).toBe(true);
    const [retriedAsk] = await getDb(ctx.db)
      .select()
      .from(ask)
      .where(eq(ask.id, claimed2!.id));
    expect(retriedAsk).toMatchObject({
      state: "queued",
      waitCause: "funding",
    });
  });
});
