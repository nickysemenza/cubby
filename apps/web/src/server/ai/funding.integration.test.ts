import { parseEntityId } from "@cubby/schemas/identifiers";
import { fromPartial } from "@total-typescript/shoehorn";
import { eq, sql } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it, vi } from "vitest";

import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import { getDb } from "~/server/db/helpers/core";
import { ask } from "~/server/db/kernel-schema";
import { aiUsage, imageProcessingJob, run } from "~/server/db/schema";
import { imageProcessAsk } from "~/server/domains/image-processing/module";
import * as companionDoorbellModule from "~/server/domains/image-processing/repo/companion-doorbell";
import { claimImageProcessingJob } from "~/server/domains/image-processing/repo/image-processing";
import { deferImageProcessingJob } from "~/server/domains/image-processing/repo/image-processing-history";
import {
  associateImagesWithProduct,
  createUploadedImageRecord,
} from "~/server/domains/image/repo/image";
import { ensureRun } from "~/server/domains/run/repo/ensure-run";
import { claimAsks, settleFailure } from "~/server/kernel/claim";
import { WorkDeferredError } from "~/server/kernel/work-errors";
import { captureBackgroundQueue } from "~/server/testing/background-queue";
import {
  createProductIdentityFixture,
  makeProductInput,
} from "~/server/testing/repo.fixtures";

import { readAiBudget } from "./budget";
import * as funding from "./funding";
import * as fundingSources from "./funding-sources";
import { readFundingWaits, resumeFundingPausedRuns } from "./funding-wait";

describe("AI window spend", () => {
  const ctx = withTestDb();
  it("reads filtered frontier usage per source, including an empty ledger", async () => {
    const now = new Date("2026-10-01T01:00:00.000Z");
    expect(await readAiBudget(ctx.db, now)).toMatchObject({
      credit: { spentUsd: 0 },
      plan: { spentUsd: 0 },
      paid: { spentUsd: 0 },
    });
    const runId = await ensureRun(ctx.db, ctx.actor, { purpose: "ai_suggest" });
    for (const [billingReason, standardCost, chargedCost] of [
      ["subscriber_credit", 0.25, 0],
      ["plan", 0.5, 0],
      ["standard", 0.75, 0.6],
      ["cache", 9, 0],
    ] as const) {
      await getDb(ctx.db)
        .insert(aiUsage)
        .values({
          runId,
          feature: "synthetic-budget",
          provider: "openai",
          model: "gpt-6.1-sol",
          operation: "synthetic.generation",
          durationMs: 1,
          createdAt: now,
          standardCost,
          chargedCost,
          costEvidence: {
            standard: { source: "estimate", pricingSource: "pi_sdk" },
            charged: { source: "estimate", pricingSource: "pi_sdk" },
            billingReason,
          },
        });
    }
    await getDb(ctx.db)
      .insert(aiUsage)
      .values([
        {
          runId,
          feature: "synthetic-budget",
          provider: "openai",
          model: "gpt-6.1-sol",
          operation: "synthetic.generation",
          durationMs: 1,
          standardCost: 10,
          createdAt: new Date("2026-09-30T23:59:59.999Z"),
        },
        {
          runId,
          feature: "synthetic-budget",
          provider: "typesafe",
          model: "typesafe/jev",
          operation: "synthetic.decision",
          durationMs: 1,
          standardCost: 10,
          createdAt: now,
        },
      ]);
    expect(await readAiBudget(ctx.db, now)).toMatchObject({
      credit: { spentUsd: 0 },
      openaiCredit: { spentUsd: 0.25 },
      plan: { spentUsd: 0.5 },
      paid: { spentUsd: 0.6 },
    });
  });
});

describe("AI funding availability", () => {
  const ctx = withTestDb();
  it("wakes only queued asks waiting for funding", async () => {
    const later = new Date(Date.now() + 60 * 60_000);
    const [fundingAsk, providerAsk, unknownAsk] = await getDb(ctx.db)
      .insert(ask)
      .values(
        (
          [
            { state: "queued", waitCause: "funding" },
            { state: "queued", waitCause: "provider_capacity" },
            { state: "unknown", waitCause: "funding" },
          ] as const
        ).map((state) => ({
          inputHash: crypto.randomUUID(),
          feature: "synthetic.funding",
          producer: "model" as const,
          promptVersion: "1",
          input: {},
          availableAt: later,
          ...state,
        })),
      )
      .returning({ id: ask.id });
    // The funding page names what the wake brings back and when it retries.
    expect((await funding.readAiFundingStatus(ctx.db)).waiting).toEqual({
      resumeAt: expect.any(String),
      runs: 0,
      work: 1,
    });
    const now = new Date();
    expect(await resumeFundingPausedRuns(ctx.db, now)).toBe(1);
    expect(await readFundingWaits(ctx.db, now)).toEqual({ runs: 0, work: 0 });
    const storedAsks = await getDb(ctx.db).select().from(ask);
    expect(
      storedAsks.find((row) => row.id === fundingAsk!.id)?.waitCause,
    ).toBeNull();
    expect(
      storedAsks.find((row) => row.id === providerAsk!.id)?.waitCause,
    ).toBe("provider_capacity");
    expect(storedAsks.find((row) => row.id === unknownAsk!.id)?.state).toBe(
      "unknown",
    );
  });

  it("counts and releases eligible Run and Job rows in a funding wake", async () => {
    const queue = captureBackgroundQueue();
    try {
      await insertWithShortcode(ctx.db, "ledgerParty", {
        name: "Synthetic funding member",
        kind: "member",
        userId: ctx.actor.userId,
      });
      const discovery = await ensureRun(ctx.db, ctx.actor, {
        purpose: "mail_discovery",
        trigger: "scheduled",
        status: "running",
        input: {
          emailAuditVersion: 1,
          mailboxId: "synthetic-funding-mailbox",
          scopedQueries: [],
          executionPolicy: "import",
        },
      });
      const imported = await ensureRun(ctx.db, ctx.actor, {
        purpose: "mail_import",
        trigger: "scheduled",
        status: "running",
      });
      const unrelated = await ensureRun(ctx.db, ctx.actor, {
        purpose: "ai_suggest",
      });
      const predecessor = await ensureRun(ctx.db, ctx.actor, {
        purpose: "mail_import",
        trigger: "scheduled",
        execution: false,
      });
      await getDb(ctx.db)
        .update(run)
        .set({ predecessorRunId: predecessor })
        .where(eq(run.id, unrelated));
      const past = new Date(Date.now() - 60_000);
      for (const [id, status] of [
        [discovery, "paused_auth"],
        [imported, "needs_review"],
        [unrelated, "paused_auth"],
        [predecessor, "paused_auth"],
      ] as const)
        await getDb(ctx.db)
          .update(run)
          .set({ status, failureCode: "execution_limit", updatedAt: past })
          .where(eq(run.id, id));
      await queue.machinery.schedulePass({
        name: "synthetic.funding",
        key: "future",
        availableAtMs: Date.now() + 60_000,
        routine: false,
      });
      const fundingPass = queue.machinery.passes.get(
        "synthetic.funding\u0000future",
      )!;
      fundingPass.waitCause = "funding";
      fundingPass.state = "waiting";
      const now = new Date(Date.now() + 1000);
      const waiting = { runs: 2, work: 0 };
      expect(await readFundingWaits(ctx.db, now)).toEqual(waiting);
      const refuse = async () => ({
        until: now.getTime() + 60_000,
        reason: "Synthetic funding refusal",
      });
      const unavailable = await fundingSources.readAiFundingSources({
        creditRefusal: refuse,
        openaiCreditRefusal: refuse,
        paidRefusal: refuse,
        planAvailability: async () => null,
      });
      const sources = vi
        .spyOn(fundingSources, "readAiFundingSources")
        .mockResolvedValueOnce(unavailable);
      try {
        expect(await resumeFundingPausedRuns(ctx.db, now)).toBe(0);
        expect(await readFundingWaits(ctx.db, now)).toEqual(waiting);
      } finally {
        sources.mockRestore();
      }
      expect(await resumeFundingPausedRuns(ctx.db, now)).toBe(3);
      expect(await readFundingWaits(ctx.db, now)).toEqual({ runs: 0, work: 0 });
      expect(
        await queue.machinery.getScheduledPass("synthetic.funding", "future"),
      ).toMatchObject({ state: "due", waitCause: null });
      const [untouched] = await getDb(ctx.db)
        .select({ status: run.status })
        .from(run)
        .where(eq(run.id, unrelated));
      expect(untouched?.status).toBe("paused_auth");
      const [superseded] = await getDb(ctx.db)
        .select({ status: run.status })
        .from(run)
        .where(eq(run.id, predecessor));
      expect(superseded?.status).toBe("paused_auth");
    } finally {
      queue.restore();
    }
  });

  it("updates cloud and device image Asks and rings parked devices on funding reset (#4181 #8)", async () => {
    const ring = vi.fn(async () => 1);
    const doorbellSpy = vi
      .spyOn(companionDoorbellModule, "companionDoorbell")
      .mockReturnValue(fromPartial({ ring }));
    try {
      const uploaded = await createUploadedImageRecord(ctx.db, {
        key: `tests/${crypto.randomUUID()}.jpg`,
        filename: "funding-reset.jpg",
        contentType: "image/jpeg",
        size: 512,
        sha256: "c".repeat(64),
      });
      const product = await createProductIdentityFixture(
        ctx.db,
        makeProductInput({ name: "Synthetic funding reset image" }),
        ctx.actor,
      );
      await associateImagesWithProduct(ctx.db, product.entityId, [
        uploaded.shortcode,
      ]);
      const imageId = parseEntityId("image", uploaded.id);
      const jobs = await getDb(ctx.db)
        .select()
        .from(imageProcessingJob)
        .where(eq(imageProcessingJob.imageId, imageId));
      const cloudJob = jobs.find((j) => j.kind === "describe_image")!;
      const deviceJob = jobs.find((j) => j.kind === "subject_lift")!;

      const future = new Date(Date.now() + 6 * 60 * 60_000);
      // Park cloud job via deferImageProcessingJob
      const cloudClaims = await claimAsks(ctx.db, [imageProcessAsk], 2);
      const cloudRunnerClaim = cloudClaims.find(
        (c) => c.id === cloudJob.askId,
      )!;
      const cloudClaimed = await claimImageProcessingJob(ctx.db, {
        kinds: ["describe_image"],
        jobId: parseEntityId("imageJob", cloudJob.id),
        leaseMs: 60_000,
        runnerClaim: cloudRunnerClaim,
      });
      expect(cloudClaimed).not.toBeNull();
      expect(
        await deferImageProcessingJob(ctx.db, {
          jobId: cloudClaimed!.id,
          attemptId: cloudClaimed!.attemptId,
          until: future,
          reason: "Synthetic cloud funding wait",
          waitReason: "ai_funding_window",
          wakeVersion: cloudClaimed!.askWakeVersion,
        }),
      ).toBe(true);

      // Park device job via deferImageProcessingJob
      const deviceClaimed = await claimImageProcessingJob(ctx.db, {
        kinds: ["subject_lift"],
        jobId: parseEntityId("imageJob", deviceJob.id),
        leaseMs: 60_000,
        processorRevisions: [deviceJob.processorRevision],
      });
      expect(deviceClaimed).not.toBeNull();
      expect(
        await deferImageProcessingJob(ctx.db, {
          jobId: deviceClaimed!.id,
          attemptId: deviceClaimed!.attemptId,
          until: future,
          reason: "Synthetic device funding wait",
          waitReason: "ai_funding_window",
          wakeVersion: deviceClaimed!.askWakeVersion,
        }),
      ).toBe(true);
      ring.mockClear();

      const now = new Date();
      expect(await resumeFundingPausedRuns(ctx.db, now)).toBeGreaterThanOrEqual(
        2,
      );
      expect(ring).toHaveBeenCalled();

      for (const [jobId, askId] of [
        [cloudJob.id, cloudClaimed!.id],
        [deviceJob.id, deviceClaimed!.id],
      ] as const) {
        const [jobRow] = await getDb(ctx.db)
          .select()
          .from(imageProcessingJob)
          .where(eq(imageProcessingJob.id, jobId));
        expect(jobRow?.waitReason).toBeNull();
        expect(jobRow!.runAt.getTime()).toBeLessThanOrEqual(
          now.getTime() + 1_000,
        );
        const [askRow] = await getDb(ctx.db)
          .select()
          .from(ask)
          .where(eq(ask.id, askId));
        expect(askRow?.waitCause).toBeNull();
        expect(askRow!.availableAt.getTime()).toBeLessThanOrEqual(
          now.getTime() + 1_000,
        );
      }
    } finally {
      doorbellSpy.mockRestore();
    }
  });

  it("releases funding waits immediately when a funding reset lands between refusal and wait recording across image, evaluation, and embedding Pass paths (#4025)", async () => {
    const queue = captureBackgroundQueue();
    const ring = vi.fn(async () => 1);
    const doorbellSpy = vi
      .spyOn(companionDoorbellModule, "companionDoorbell")
      .mockReturnValue(fromPartial({ ring }));
    try {
      const future = new Date(Date.now() + 6 * 60 * 60_000);

      // 1. Image paths (cloud + device): claim -> funding reset -> deferImageProcessingJob releases immediately.
      const uploaded = await createUploadedImageRecord(ctx.db, {
        key: `tests/${crypto.randomUUID()}.jpg`,
        filename: "funding-race.jpg",
        contentType: "image/jpeg",
        size: 512,
        sha256: "d".repeat(64),
      });
      const product = await createProductIdentityFixture(
        ctx.db,
        makeProductInput({ name: "Synthetic funding race image" }),
        ctx.actor,
      );
      await associateImagesWithProduct(ctx.db, product.entityId, [
        uploaded.shortcode,
      ]);
      const imageId = parseEntityId("image", uploaded.id);
      const jobs = await getDb(ctx.db)
        .select()
        .from(imageProcessingJob)
        .where(eq(imageProcessingJob.imageId, imageId));
      const cloudJob = jobs.find((j) => j.kind === "describe_image")!;
      const deviceJob = jobs.find((j) => j.kind === "subject_lift")!;

      const cloudClaims = await claimAsks(ctx.db, [imageProcessAsk], 2);
      const cloudClaimed = await claimImageProcessingJob(ctx.db, {
        kinds: ["describe_image"],
        jobId: parseEntityId("imageJob", cloudJob.id),
        leaseMs: 60_000,
        runnerClaim: cloudClaims.find((c) => c.id === cloudJob.askId)!,
      });
      const deviceClaimed = await claimImageProcessingJob(ctx.db, {
        kinds: ["subject_lift"],
        jobId: parseEntityId("imageJob", deviceJob.id),
        leaseMs: 60_000,
        processorRevisions: [deviceJob.processorRevision],
      });
      expect(cloudClaimed).not.toBeNull();
      expect(deviceClaimed).not.toBeNull();

      // 2. Evaluation Ask path: claim -> funding reset -> settleFailure releases immediately.
      const evalToken = crypto.randomUUID();
      const [racedEvalAsk, unracedEvalAsk] = await getDb(ctx.db)
        .insert(ask)
        .values([
          {
            inputHash: crypto.randomUUID(),
            feature: "synthetic.eval.raced",
            producer: "model",
            promptVersion: "1",
            input: {},
            state: "queued",
            claimToken: evalToken,
            claimDeadline: new Date(Date.now() + 60_000),
            wakeVersion: 0,
          },
          {
            inputHash: crypto.randomUUID(),
            feature: "synthetic.eval.unraced",
            producer: "model",
            promptVersion: "1",
            input: {},
            state: "queued",
            claimToken: crypto.randomUUID(),
            claimDeadline: new Date(Date.now() + 60_000),
            wakeVersion: 0,
          },
        ])
        .returning();

      // 3. Embedding Pass path: running `embedding.sync` -> funding reset -> settlePass releases immediately.
      await queue.machinery.schedulePass({
        name: "embedding.sync",
        key: "default",
        routine: false,
      });
      const claimedPass = queue.machinery
        .claimDuePasses()
        .find((p) => p.name === "embedding.sync");
      expect(claimedPass?.name).toBe("embedding.sync");

      // Interleave: funding reset lands AFTER refusal and BEFORE wait recording!
      ring.mockClear();
      await resumeFundingPausedRuns(ctx.db, new Date());

      // Now record waits on all three paths with the pre-reset wakeVersion / claim token.
      expect(
        await deferImageProcessingJob(ctx.db, {
          jobId: cloudClaimed!.id,
          attemptId: cloudClaimed!.attemptId,
          until: future,
          reason: "Synthetic cloud funding refusal",
          waitReason: "ai_funding_window",
          wakeVersion: cloudClaimed!.askWakeVersion,
        }),
      ).toBe(true);
      expect(
        await deferImageProcessingJob(ctx.db, {
          jobId: deviceClaimed!.id,
          attemptId: deviceClaimed!.attemptId,
          until: future,
          reason: "Synthetic device funding refusal",
          waitReason: "ai_funding_window",
          wakeVersion: deviceClaimed!.askWakeVersion,
        }),
      ).toBe(true);
      expect(ring).toHaveBeenCalled();

      for (const [jobId, askId] of [
        [cloudJob.id, cloudClaimed!.id],
        [deviceJob.id, deviceClaimed!.id],
      ] as const) {
        const [jobRow] = await getDb(ctx.db)
          .select()
          .from(imageProcessingJob)
          .where(eq(imageProcessingJob.id, jobId));
        expect(jobRow?.waitReason).toBeNull();
        expect(jobRow!.runAt.getTime()).toBeLessThan(future.getTime() - 60_000);
        const [askRow] = await getDb(ctx.db)
          .select()
          .from(ask)
          .where(eq(ask.id, askId));
        expect(askRow?.waitCause).toBeNull();
        expect(askRow!.availableAt.getTime()).toBeLessThan(
          future.getTime() - 60_000,
        );
      }

      // Evaluation Ask raced path releases immediately.
      await settleFailure(
        getDb(ctx.db),
        { table: "Ask", id: racedEvalAsk!.id },
        evalToken,
        0,
        new WorkDeferredError(
          "Synthetic eval funding refusal",
          future,
          "ai_funding_window",
        ),
        0,
      );
      const [settledRacedEval] = await getDb(ctx.db)
        .select()
        .from(ask)
        .where(eq(ask.id, racedEvalAsk!.id));
      expect(settledRacedEval?.waitCause).toBeNull();
      expect(settledRacedEval!.availableAt.getTime()).toBeLessThan(
        future.getTime() - 60_000,
      );

      // Unraced evaluation Ask (matching current wakeVersion after reset) still parks at `future`.
      const [currentUnraced] = (
        await getDb(ctx.db).execute<{
          claimToken: string;
          wakeVersion: number;
        }>(
          sql`SELECT "claimToken", "wakeVersion" FROM "Ask" WHERE id = ${unracedEvalAsk!.id}::uuid`,
        )
      ).rows;
      await settleFailure(
        getDb(ctx.db),
        { table: "Ask", id: unracedEvalAsk!.id },
        currentUnraced!.claimToken,
        0,
        new WorkDeferredError(
          "Synthetic unraced eval funding refusal",
          future,
          "ai_funding_window",
        ),
        currentUnraced!.wakeVersion,
      );
      const [settledUnracedEval] = await getDb(ctx.db)
        .select()
        .from(ask)
        .where(eq(ask.id, unracedEvalAsk!.id));
      expect(settledUnracedEval?.waitCause).toBe("funding");
      expect(settledUnracedEval!.availableAt.getTime()).toBeGreaterThan(
        future.getTime() - 5_000,
      );

      // Embedding Pass raced path releases immediately to `due` with `waitCause: null`.
      const racedPassSettled = await queue.machinery.settlePass({
        name: "embedding.sync",
        key: "default",
        token: claimedPass!.token,
        outcome: "error",
        done: false,
        cursor: null,
        failureKind: "deferred",
        waitCause: "funding",
        nextDueAtMs: future.getTime(),
        error: "Synthetic embedding funding refusal",
      });
      expect(racedPassSettled).toMatchObject({
        accepted: true,
        state: "due",
      });
      expect(
        await queue.machinery.getScheduledPass("embedding.sync", "default"),
      ).toMatchObject({
        state: "due",
        waitCause: null,
      });

      // Unraced embedding Pass parks normally at `future` with `waitCause: "funding"`.
      const unracedPassClaim = queue.machinery
        .claimDuePasses()
        .find((p) => p.name === "embedding.sync");
      expect(unracedPassClaim?.name).toBe("embedding.sync");
      const unracedPassSettled = await queue.machinery.settlePass({
        name: "embedding.sync",
        key: "default",
        token: unracedPassClaim!.token,
        outcome: "error",
        done: false,
        cursor: null,
        failureKind: "deferred",
        waitCause: "funding",
        nextDueAtMs: future.getTime(),
        error: "Synthetic unraced embedding funding refusal",
      });
      expect(unracedPassSettled).toMatchObject({
        accepted: true,
        state: "waiting",
      });
      expect(
        await queue.machinery.getScheduledPass("embedding.sync", "default"),
      ).toMatchObject({
        state: "waiting",
        waitCause: "funding",
      });
    } finally {
      doorbellSpy.mockRestore();
      queue.restore();
    }
  });
});
