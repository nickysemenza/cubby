import { parseEntityId, parseShortcodeFor } from "@cubby/schemas/identifiers";
import { DECISION_MODEL, QUALITY_MODEL } from "@cubby/schemas/values/ai/models";
import { fromPartial } from "@total-typescript/shoehorn";
import { eq } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it, vi } from "vite-plus/test";

import * as companionDoorbellModule from "~/domains/image-processing/server/repo/companion-doorbell";
import { claimImageProcessingJob } from "~/domains/image-processing/server/repo/image-processing";
import { deferImageProcessingJob } from "~/domains/image-processing/server/repo/image-processing-history";
import {
  associateImagesWithProduct,
  createUploadedImageRecord,
} from "~/domains/image/server/repo/image";
import { ensureRun } from "~/domains/run/server/repo/ensure-run";
import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import { getDb } from "~/server/db/helpers/core";
import { aiUsage, imageProcessingJob, run } from "~/server/db/schema";
import { captureBackgroundQueue } from "~/server/testing/background-queue";
import {
  createProductIdentityFixture,
  makeProductInput,
} from "~/server/testing/repo.fixtures";

import * as budgetModule from "./budget";
import { readAiBudget } from "./budget";
import * as fundingSources from "./funding-sources";
import {
  readFundingWaits,
  resumeFundingPausedRuns,
  stopForFunding,
} from "./funding-wait";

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
          model: QUALITY_MODEL,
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
          model: QUALITY_MODEL,
          operation: "synthetic.generation",
          durationMs: 1,
          standardCost: 10,
          createdAt: new Date("2026-09-30T23:59:59.999Z"),
        },
        {
          runId,
          feature: "synthetic-budget",
          provider: "typesafe",
          model: DECISION_MODEL,
          operation: "synthetic.decision",
          durationMs: 1,
          standardCost: 10,
          createdAt: now,
        },
      ]);
    expect(await readAiBudget(ctx.db, now)).toMatchObject({
      credit: { spentUsd: 0 },
      openaiCredit: { spentUsd: 0.25 },
      googleCredit: { spentUsd: 0 },
      plan: { spentUsd: 0.5 },
      paid: { spentUsd: 0.6 },
    });
  });
});

describe("AI funding availability", () => {
  const ctx = withTestDb();
  it("counts and releases eligible Run rows in a funding wake", async () => {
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
      const now = new Date(Date.now() + 1000);
      const waiting = { runs: 2, work: 0 };
      expect(await readFundingWaits(ctx.db, now)).toEqual(waiting);
      const refusal = {
        until: now.getTime() + 60_000,
        reason: "Synthetic funding refusal",
      };
      const unavailable = await fundingSources.readAiFundingSources({
        gatewayRefusals: async () => ({
          credit: refusal,
          openaiCredit: refusal,
          googleCredit: refusal,
          paid: refusal,
        }),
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
      expect(await resumeFundingPausedRuns(ctx.db, now)).toBe(2);
      expect(await readFundingWaits(ctx.db, now)).toEqual({ runs: 0, work: 0 });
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

  it("keeps included-only purchase_repair Runs paused when only paid funding is available", async () => {
    const queue = captureBackgroundQueue();
    try {
      await insertWithShortcode(ctx.db, "ledgerParty", {
        name: "Synthetic paid-only member",
        kind: "member",
        userId: ctx.actor.userId,
      });
      const publicIncluded = await ensureRun(ctx.db, ctx.actor, {
        purpose: "purchase_repair",
        trigger: "manual",
        status: "running",
        input: {
          kind: "included_product_research",
          targetKind: "product",
          mode: "investigate",
          productId: crypto.randomUUID(),
          productShortcode: parseShortcodeFor("product", "PRD-4K7M2"),
          productName: "Synthetic included product",
          publicResearch: true,
          vendorId: null,
          initialUrl: null,
          allowedOrigins: [],
        },
      });
      const privateIncluded = await ensureRun(ctx.db, ctx.actor, {
        purpose: "purchase_repair",
        trigger: "manual",
        status: "running",
        input: {
          kind: "purchase_repair",
          mode: "repair",
          purchaseId: crypto.randomUUID(),
          purchaseShortcode: parseShortcodeFor("purchase", "PUR-4K7M2"),
          initialUrl: null,
          allowedOrigins: [],
          includedOnly: true,
        },
      });
      const defaultRepair = await ensureRun(ctx.db, ctx.actor, {
        purpose: "purchase_repair",
        trigger: "manual",
        status: "running",
        input: {
          kind: "purchase_repair",
          mode: "repair",
          purchaseId: crypto.randomUUID(),
          purchaseShortcode: parseShortcodeFor("purchase", "PUR-4K7M3"),
          initialUrl: null,
          allowedOrigins: [],
        },
      });
      const mailImport = await ensureRun(ctx.db, ctx.actor, {
        purpose: "mail_import",
        trigger: "scheduled",
        status: "running",
      });
      const past = new Date(Date.now() - 60_000);
      for (const id of [
        publicIncluded,
        privateIncluded,
        defaultRepair,
        mailImport,
      ])
        await getDb(ctx.db)
          .update(run)
          .set({
            status: "paused_auth",
            failureCode: "execution_limit",
            updatedAt: past,
          })
          .where(eq(run.id, id));
      const now = new Date(Date.now() + 1000);
      const refusal = {
        until: now.getTime() + 60_000,
        reason: "Synthetic included refusal",
      };
      const paidOnly = await fundingSources.readAiFundingSources({
        gatewayRefusals: async () => ({
          credit: refusal,
          openaiCredit: refusal,
          googleCredit: refusal,
        }),
        planAvailability: async () => null,
      });
      const statusOf = async (id: typeof publicIncluded) =>
        (
          await getDb(ctx.db)
            .select({ status: run.status })
            .from(run)
            .where(eq(run.id, id))
        )[0]?.status;
      const sources = vi
        .spyOn(fundingSources, "readAiFundingSources")
        .mockResolvedValueOnce(paidOnly);
      try {
        expect(await resumeFundingPausedRuns(ctx.db, now)).toBe(2);
      } finally {
        sources.mockRestore();
      }
      expect(await statusOf(defaultRepair)).toBe("running");
      expect(await statusOf(mailImport)).toBe("running");
      expect(await statusOf(publicIncluded)).toBe("paused_auth");
      expect(await statusOf(privateIncluded)).toBe("paused_auth");
      expect(await readFundingWaits(ctx.db, now)).toEqual({ runs: 2, work: 0 });

      const includedAvailable = await fundingSources.readAiFundingSources({
        gatewayRefusals: async () => ({
          credit: refusal,
          openaiCredit: refusal,
          paid: refusal,
        }),
        planAvailability: async () => null,
      });
      const includedSpy = vi
        .spyOn(fundingSources, "readAiFundingSources")
        .mockResolvedValueOnce(includedAvailable);
      try {
        expect(await resumeFundingPausedRuns(ctx.db, now)).toBe(2);
      } finally {
        includedSpy.mockRestore();
      }
      expect(await statusOf(publicIncluded)).toBe("running");
      expect(await statusOf(privateIncluded)).toBe("running");
      expect(await readFundingWaits(ctx.db, now)).toEqual({ runs: 0, work: 0 });
    } finally {
      queue.restore();
    }
  });

  it("wakes cloud and device image jobs and rings parked devices on funding reset (#4181 #8)", async () => {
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
      const cloudClaimed = await claimImageProcessingJob(ctx.db, {
        kinds: ["describe_image"],
        jobId: parseEntityId("imageJob", cloudJob.id),
        leaseMs: 60_000,
      });
      expect(cloudClaimed).not.toBeNull();
      expect(
        await deferImageProcessingJob(ctx.db, {
          jobId: cloudClaimed!.id,
          attemptId: cloudClaimed!.attemptId,
          until: future,
          reason: "Synthetic cloud funding wait",
          waitReason: "ai_funding_window",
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
        }),
      ).toBe(true);
      ring.mockClear();

      const now = new Date();
      expect(await resumeFundingPausedRuns(ctx.db, now)).toBeGreaterThanOrEqual(
        2,
      );
      expect(ring).toHaveBeenCalled();

      for (const jobId of [cloudJob.id, deviceJob.id]) {
        const [jobRow] = await getDb(ctx.db)
          .select()
          .from(imageProcessingJob)
          .where(eq(imageProcessingJob.id, jobId));
        expect(jobRow?.waitReason).toBeNull();
        expect(jobRow!.runAt.getTime()).toBeLessThanOrEqual(
          now.getTime() + 1_000,
        );
      }
    } finally {
      doorbellSpy.mockRestore();
    }
  });

  it("stops for funding without reading window spend and preserves mail_reclassify exclusion", async () => {
    const budgetSpy = vi.spyOn(budgetModule, "readAiBudget");
    try {
      await insertWithShortcode(ctx.db, "ledgerParty", {
        name: "Synthetic stop member",
        kind: "member",
        userId: ctx.actor.userId,
      });
      const recoverable = await ensureRun(ctx.db, ctx.actor, {
        purpose: "mail_import",
        trigger: "scheduled",
        status: "running",
      });
      const reclassify = await ensureRun(ctx.db, ctx.actor, {
        purpose: "mail_reclassify",
        trigger: "manual",
        status: "running",
      });
      const reason =
        'OpenAI API error (403): {"message":"Insufficient balance; add money to your gateway"}';

      const stop = await stopForFunding(ctx.db, recoverable, reason);
      await stopForFunding(ctx.db, reclassify, reason);

      expect(budgetSpy).not.toHaveBeenCalled();

      const [pausedImport] = await getDb(ctx.db)
        .select({
          status: run.status,
          failureCode: run.failureCode,
          progress: run.progress,
        })
        .from(run)
        .where(eq(run.id, recoverable));
      expect(pausedImport).toMatchObject({
        status: "paused_auth",
        failureCode: "execution_limit",
        progress: { fundingWaitUntil: stop.until.toISOString() },
      });

      const [pausedReclassify] = await getDb(ctx.db)
        .select({
          status: run.status,
          failureCode: run.failureCode,
          progress: run.progress,
        })
        .from(run)
        .where(eq(run.id, reclassify));
      expect(pausedReclassify).toMatchObject({
        status: "paused_auth",
        failureCode: "execution_limit",
      });
      expect(pausedReclassify?.progress).not.toMatchObject({
        fundingWaitUntil: expect.any(String),
      });
    } finally {
      budgetSpy.mockRestore();
    }
  });
});
