import { entityFieldEnvelopeSchemas } from "@cubby/schemas/entity-field-envelopes";
import { fieldValueOf } from "@cubby/schemas/field-envelope";
import { parseEntityId, parseShortcodeFor } from "@cubby/schemas/identifiers";
import { generateShortcode } from "@cubby/shared";
import { eq } from "drizzle-orm";
import { withTestDb } from "tooling/test-setup";
import { describe, expect, it } from "vitest";
import { z } from "zod";

import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import { getDb } from "~/server/db/helpers/core";
import { aiUsage, imageProcessingJob, answer } from "~/server/db/schema";
import { imageJobRepository } from "~/server/domains/image-job/repo";
import { readDeviceBacklog } from "~/server/domains/image-processing/repo/device-backlog";
import { seedImageExecutionReceipts } from "~/server/domains/image-processing/repo/image-execution.fixtures";
import { updateImageExecution } from "~/server/domains/image-processing/repo/image-execution.fixtures";
import { ensureRun } from "~/server/domains/run/repo/ensure-run";
import { kernelCtx } from "~/server/domains/run/service/suggestion-sweep.fixtures";
import { entityCommandSchema } from "~/server/entity-kernel/contracts";
import { executeEntity } from "~/server/entity-kernel/execute";
import { getConnectedRecords } from "~/server/generic/entity-links/repo/connected-records";
import {
  createImageFixture,
  insertEntityFixtures,
} from "~/server/testing/repo.fixtures";

describe("image job cost", () => {
  const ctx = withTestDb();

  const job = async (
    state: "ready" | "pending" = "ready",
    imageHash = "b".repeat(64),
  ) => {
    const image = await createImageFixture(
      ctx.db,
      `synthetic-job-cost-${crypto.randomUUID()}`,
      { sha256: imageHash },
    );
    const [row] = await insertEntityFixtures(
      ctx.db,
      imageProcessingJob,
      "imageJob",
      [
        {
          lane: state === "pending" ? "device" : "cloud",
          shortcode: generateShortcode("imageJob"),
          imageId: parseEntityId("image", image.id),
          kind: "describe_image",
          state,
          sourceContentHash: "b".repeat(64),
          processorRevision: 1,
        },
      ],
    );
    if (!row) throw new Error("fixture: image job not created");
    return row;
  };

  // Only retained image execution Answers own these totals. Legacy usage and
  // another Ask family's receipt key must not contribute, including on a batch read.
  it("reads retained Answer cost once and excludes unrelated usage", async () => {
    const runId = await ensureRun(ctx.db, ctx.actor, { purpose: "ai_suggest" });
    const target = await job();
    const other = await job();
    const attempts = [crypto.randomUUID(), crypto.randomUUID()];
    await seedImageExecutionReceipts(
      ctx.db,
      attempts.map((id, index) => ({
        id,
        jobId: target.id,
        number: index + 1,
        state: "ready",
      })),
    );
    const usage = (jobKind: string, jobId: string, chargedCost: number) => ({
      runId,
      jobKind,
      jobId,
      feature: "synthetic-image",
      provider: "test",
      model: "test-model",
      operation: "describe",
      chargedCost,
      standardCost: chargedCost * 2,
      status: "succeeded" as const,
      durationMs: 1,
    });
    await getDb(ctx.db)
      .insert(aiUsage)
      .values([
        usage("image_processing_attempt", attempts[0]!, 0.5),
        usage("image_processing_attempt", attempts[1]!, 1),
        usage("describe_image", target.id, 2),
        usage("describe_image", other.id, 16),
      ]);
    const { queueAsk } = await import("~/server/kernel/api");
    const { cloudImageAsk } =
      await import("~/server/domains/image-processing/module");
    for (const [generation, cost] of [
      250000, 500000, 1000000, 16000000,
    ].entries()) {
      const kind =
        generation === 3
          ? { ...cloudImageAsk, feature: "synthetic.unrelated" }
          : cloudImageAsk;
      const id = await queueAsk(ctx.db, kind, {
        receiptId: target.id,
        imageId: target.imageId,
        sourceContentHash: target.sourceContentHash,
        processorRevision: target.processorRevision,
        kind: target.kind,
        generation,
      });
      const { ask } = await import("~/server/db/kernel-schema");
      const [owed] = await getDb(ctx.db)
        .select()
        .from(ask)
        .where(eq(ask.id, id));
      if (!owed) throw new Error("Expected synthetic Ask");
      await getDb(ctx.db)
        .insert(answer)
        .values({
          inputHash: owed.inputHash,
          feature: owed.feature,
          producer: "image",
          promptVersion: "1",
          askId: id,
          claimToken: attempts[generation] ?? crypto.randomUUID(),
          costMicros: cost,
          raw: JSON.stringify({ standardCostMicros: cost * 2 }),
          output: { synthetic: true },
        });
    }
    const read = await executeEntity(
      kernelCtx(ctx),
      entityCommandSchema.parse({
        action: "get",
        entity: "imageJob",
        id: target.shortcode,
      }),
    );
    const { item } = z
      .object({ item: entityFieldEnvelopeSchemas.imageJob.detail })
      .parse(read);
    expect(fieldValueOf(item.fields.chargedCost)).toBe(1.75);
    expect(fieldValueOf(item.fields.standardCost)).toBe(3.5);
    const page = await imageJobRepository.repository.read(
      kernelCtx(ctx),
      [
        parseShortcodeFor("imageJob", target.shortcode),
        parseShortcodeFor("imageJob", other.shortcode),
      ],
      ["chargedCost", "standardCost"],
    );
    expect(page.data).toHaveLength(2);
    expect(page.data).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: target.shortcode,
          chargedCost: 1.75,
          standardCost: 3.5,
        }),
        expect.objectContaining({
          id: other.shortcode,
          chargedCost: 0,
          standardCost: 0,
        }),
      ]),
    );
  });

  it("shows the Device holding a live lease, its expiry, and the device backlog", async () => {
    const installationId = crypto.randomUUID();
    const device = await insertWithShortcode(ctx.db, "device", {
      name: "Synthetic Mac",
      installationId,
      platform: "macos",
    });
    const held = await job("pending");
    const parked = await job("pending");
    const attemptId = crypto.randomUUID();
    await seedImageExecutionReceipts(ctx.db, {
      id: attemptId,
      jobId: held.id,
      number: 1,
      state: "leased",
      executor: {
        kind: "device",
        deviceId: installationId,
        name: "Synthetic Mac",
        platform: "macos",
        appVersion: "1",
        osVersion: "26",
      },
    });
    // A reclaim within the window is a second claim of the same Job.
    await seedImageExecutionReceipts(ctx.db, {
      id: crypto.randomUUID(),
      jobId: held.id,
      number: 2,
      state: "expired",
      executor: {
        kind: "device",
        deviceId: installationId,
        name: "Synthetic Mac",
        platform: "macos",
        appVersion: "1",
        osVersion: "26",
      },
    });
    const leaseExpiresAt = new Date(Date.now() + 60_000);
    await updateImageExecution(ctx.db, held.id, {
      attemptId,
      leaseUntil: leaseExpiresAt,
    });
    const read = async (shortcode: string) =>
      executeEntity(
        kernelCtx(ctx),
        entityCommandSchema.parse({
          action: "get",
          entity: "imageJob",
          id: shortcode,
        }),
      );
    const reply = z.object({
      item: entityFieldEnvelopeSchemas.imageJob.detail,
    });
    const active = reply.parse(await read(held.shortcode)).item;
    expect(fieldValueOf(active.fields.state)).toBe("leased");
    expect(active.leaseDeviceId).toBe(device.shortcode);
    expect(fieldValueOf(active.fields.leaseExpiresAt)).toEqual(leaseExpiresAt);
    const waiting = reply.parse(await read(parked.shortcode)).item;
    expect(waiting.leaseDeviceId).toBeNull();
    expect(fieldValueOf(waiting.fields.leaseExpiresAt)).toBeNull();
    expect(await readDeviceBacklog(ctx.db)).toMatchObject({
      waiting: 1,
      workingDevices: 1,
      claimsPerMinute: 0.2,
      etaSeconds: null,
    });
    // Displayed attention includes both stopped jobs and open jobs backing off.
    await getDb(ctx.db)
      .update(imageProcessingJob)
      .set({
        state: "failed",
        failures: 1,
        lastError: "guardrail_violation: Synthetic refusal",
      })
      .where(eq(imageProcessingJob.id, parked.id));
    const stopped = reply.parse(await read(parked.shortcode)).item;
    expect(fieldValueOf(stopped.fields.state)).toBe("failed");
    expect(fieldValueOf(stopped.fields.waitingOn)).toBeNull();
    await getDb(ctx.db)
      .update(imageProcessingJob)
      .set({
        state: "pending",
        failures: 40,
        runAt: new Date(Date.now() + 60_000),
      })
      .where(eq(imageProcessingJob.id, parked.id));
    const retrying = reply.parse(await read(parked.shortcode)).item;
    expect(fieldValueOf(retrying.fields.state)).toBe("failed");
    expect(fieldValueOf(retrying.fields.waitingOn)).toContain("Backing off");

    const source = {
      entityKind: "imageJob" as const,
      entityId: held.shortcode,
    };
    const devices = () =>
      getConnectedRecords(ctx.db, { source, viewKey: "entity:device" });
    expect((await devices()).items.map((item) => item.target.entityId)).toEqual(
      [device.shortcode],
    );
    await updateImageExecution(ctx.db, held.id, { leaseUntil: new Date(0) });
    expect((await devices()).totalCount).toBe(1);
    await updateImageExecution(ctx.db, held.id, { leaseUntil: null });
    expect((await devices()).totalCount).toBe(0);
  });

  it("estimates from accepted device completions on current sources, not claims or intermediate results", async () => {
    await job("pending");
    const completed = await job();
    const stale = await job("ready", "c".repeat(64));
    const pending = await job("pending");
    const now = new Date();
    const device = {
      kind: "device" as const,
      deviceId: crypto.randomUUID(),
      name: "Synthetic Mac",
      platform: "macos" as const,
      appVersion: "1",
      osVersion: "26",
    };
    const attempt = (jobId: typeof completed.id, number: number) => ({
      id: crypto.randomUUID(),
      jobId,
      number,
      executor: device,
      completedAt: now,
    });
    await seedImageExecutionReceipts(ctx.db, [
      {
        ...attempt(completed.id, 1),
        state: "ready",
        result: { status: "completed" },
      },
      // Multiple accepted attempts of one job do not inflate its completion rate.
      {
        ...attempt(completed.id, 2),
        state: "ready",
        result: { status: "completed" },
      },
      {
        ...attempt(stale.id, 1),
        state: "ready",
        result: { status: "completed" },
      },
      {
        ...attempt(pending.id, 1),
        state: "waiting",
        result: { status: "normalized" },
      },
      {
        ...attempt(pending.id, 2),
        state: "failed",
        result: { status: "failed" },
      },
      { ...attempt(pending.id, 3), state: "expired" },
      {
        ...attempt(completed.id, 3),
        state: "ready",
        result: { status: "completed" },
        completedAt: new Date(now.getTime() - 11 * 60_000),
      },
    ]);
    expect(await readDeviceBacklog(ctx.db, now)).toMatchObject({
      waiting: 2,
      etaSeconds: 1200,
    });
  });
});
