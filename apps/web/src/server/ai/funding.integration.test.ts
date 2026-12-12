import { parseEntityId } from "@cubby/schemas/identifiers";
import { fromPartial } from "@total-typescript/shoehorn";
import { eq } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it, vi } from "vite-plus/test";

import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import { getDb } from "~/server/db/helpers/core";
import { aiUsage, imageProcessingJob, run } from "~/server/db/schema";
import * as companionDoorbellModule from "~/server/domains/image-processing/repo/companion-doorbell";
import { claimImageProcessingJob } from "~/server/domains/image-processing/repo/image-processing";
import { deferImageProcessingJob } from "~/server/domains/image-processing/repo/image-processing-history";
import {
  associateImagesWithProduct,
  createUploadedImageRecord,
} from "~/server/domains/image/repo/image";
import { ensureRun } from "~/server/domains/run/repo/ensure-run";
import { captureBackgroundQueue } from "~/server/testing/background-queue";
import {
  createProductIdentityFixture,
  makeProductInput,
} from "~/server/testing/repo.fixtures";

import { readAiBudget } from "./budget";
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
});
