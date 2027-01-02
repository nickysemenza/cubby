import {
  imageId as parseImageId,
  runEntityId,
} from "@cubby/schemas/identifiers";
import { runSummary } from "@cubby/schemas/run";
import { QUALITY_MODEL } from "@cubby/schemas/values/ai/models";
import { asc, eq } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { startPhotoInventoryRun } from "~/domains/photo-import/server/repo/run/photo-run";
import { runHandlers } from "~/domains/run/server/operations/run.server";
import { getRunWorkProgress } from "~/domains/run/server/repo/work-progress";
import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import { getDb } from "~/server/db/helpers/core";
import { aiUsage, photoRunImage, run as runTable } from "~/server/db/schema";
import { systemPrincipal } from "~/server/http/authenticate";
import { requireActor } from "~/server/http/request-context";
import { createTestRequestContext } from "~/server/testing/request-context";

import { listRuns, reportRunTargetDeviceWork } from "./run-target";

// A left join with no calls is free; priced calls sum into `chargedCost` while
// unpriced calls are tracked separately in `chargedUnpricedCount`.
describe("import run summary pricing", () => {
  const ctx = withTestDb();
  it.each([
    { costs: [], expected: 0, unpriced: 0 },
    { costs: [0.125, 0.25], expected: 0.375, unpriced: 0 },
    { costs: [null], expected: 0, unpriced: 1 },
    { costs: [0.125, null], expected: 0.125, unpriced: 1 },
  ])("preserves spend for $costs", async ({ costs, expected, unpriced }) => {
    const party = await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Synthetic pricing member",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const run = await startPhotoInventoryRun(ctx.db, {
      ledgerPartyId: party.id,
      actorUserId: ctx.actor.userId,
    });
    if (costs.length)
      await getDb(ctx.db)
        .insert(aiUsage)
        .values(
          costs.map((chargedCost): typeof aiUsage.$inferInsert => ({
            feature: "synthetic",
            provider: "openai",
            model: QUALITY_MODEL,
            operation: "synthetic.summary",
            runId: runEntityId.parse(run.id),
            durationMs: 1,
            transport: "gateway",
            chargedCost,
          })),
        );
    const [summary] = await listRuns(ctx.db, party.id);
    expect(summary?.chargedCost).toBe(expected);
    expect(summary?.chargedUnpricedCount).toBe(unpriced);
    const parsed = runSummary.parse({
      ...summary,
      startedAt: summary!.startedAt.toISOString(),
      endedAt: summary!.endedAt?.toISOString() ?? null,
    });
    expect(parsed.chargedCost).toBe(summary!.chargedCost);
    expect(parsed.chargedUnpricedCount).toBe(unpriced);
  });
});

describe("run.reportDeviceWork", () => {
  const ctx = withTestDb();

  async function seedPhotoRunTarget() {
    const party = await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Device work test member",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const run = await startPhotoInventoryRun(ctx.db, {
      ledgerPartyId: party.id,
      actorUserId: ctx.actor.userId,
    });
    const image = await insertWithShortcode(ctx.db, "image", {
      key: `test-photos/${crypto.randomUUID()}.jpg`,
      filename: "device-work.jpg",
      contentType: "image/jpeg",
      size: 100,
      status: "UPLOADED",
    });
    await getDb(ctx.db)
      .insert(photoRunImage)
      .values({
        runId: runEntityId.parse(run.id),
        imageId: parseImageId.parse(image.id),
        targetFingerprint: "device-work-test-fingerprint",
      });
    return { runShortcode: run.publicId, imageShortcode: image.shortcode };
  }

  it("is idempotent on a repeated report", async () => {
    const { runShortcode, imageShortcode } = await seedPhotoRunTarget();
    const first = await reportRunTargetDeviceWork(ctx.db, {
      run: runShortcode,
      image: imageShortcode,
      state: "running",
    });
    expect(first).toEqual({ recorded: true });

    const second = await reportRunTargetDeviceWork(ctx.db, {
      run: runShortcode,
      image: imageShortcode,
      state: "running",
    });
    expect(second).toEqual({ recorded: true });

    const [row] = await getDb(ctx.db)
      .select({
        deviceWorkState: photoRunImage.deviceWorkState,
        deviceWorkAttempts: photoRunImage.deviceWorkAttempts,
      })
      .from(photoRunImage);
    // Repeating the same state must not double-count an attempt.
    expect(row?.deviceWorkState).toBe("running");
    expect(row?.deviceWorkAttempts).toBe(0);
  });

  it("records a retried image report on each membership after a merge", async () => {
    const { runShortcode, imageShortcode } = await seedPhotoRunTarget();
    const database = getDb(ctx.db);
    const [target] = await database.select().from(photoRunImage);
    await database.insert(photoRunImage).values({
      runId: target!.runId,
      imageId: target!.imageId,
      workKey: "second-work-key",
      targetFingerprint: "second-target-fingerprint",
      deviceWorkAttempts: 2,
    });

    const report = {
      run: runShortcode,
      image: imageShortcode,
      state: "failed" as const,
      error: "decoder failed",
    };
    await reportRunTargetDeviceWork(ctx.db, report);
    await reportRunTargetDeviceWork(ctx.db, report);
    expect(
      await database
        .select({
          state: photoRunImage.deviceWorkState,
          attempts: photoRunImage.deviceWorkAttempts,
          error: photoRunImage.deviceWorkError,
        })
        .from(photoRunImage)
        .orderBy(asc(photoRunImage.deviceWorkAttempts)),
    ).toEqual([
      { state: "failed", attempts: 1, error: report.error },
      { state: "failed", attempts: 3, error: report.error },
    ]);

    await reportRunTargetDeviceWork(ctx.db, { ...report, state: "completed" });
    await reportRunTargetDeviceWork(ctx.db, report);
    const settled = await database
      .select({ state: photoRunImage.deviceWorkState })
      .from(photoRunImage);
    expect(settled).toEqual([{ state: "completed" }, { state: "completed" }]);
  });

  it("rejects a caller with no linked member ledger party", async () => {
    const principal = systemPrincipal(
      requireActor(
        createTestRequestContext(ctx.db, {
          auth: { userId: ctx.actor.userId },
        }),
      ),
    );
    await expect(
      runHandlers.operations.reportDeviceWork({
        data: { run: "RUN-ABCD", image: "IMG-ABCD", state: "queued" },
        request: {
          principal,
          headers: new Headers(),
          signal: new AbortController().signal,
        },
      }),
    ).resolves.toMatchObject({
      ok: false,
      error: {
        message: expect.stringMatching(/not linked to a member ledger party/),
      },
    });
  });

  it("rejects an image that is not a target of the run", async () => {
    const { runShortcode } = await seedPhotoRunTarget();
    const otherImage = await insertWithShortcode(ctx.db, "image", {
      key: `test-photos/${crypto.randomUUID()}.jpg`,
      filename: "unrelated.jpg",
      contentType: "image/jpeg",
      size: 100,
      status: "UPLOADED",
    });
    await expect(
      reportRunTargetDeviceWork(ctx.db, {
        run: runShortcode,
        image: otherImage.shortcode,
        state: "queued",
      }),
    ).rejects.toThrow(/no photo target/);
  });

  it("increments attempts only on transition into failed, not on repeats", async () => {
    const { runShortcode, imageShortcode } = await seedPhotoRunTarget();
    await reportRunTargetDeviceWork(ctx.db, {
      run: runShortcode,
      image: imageShortcode,
      state: "running",
    });
    await reportRunTargetDeviceWork(ctx.db, {
      run: runShortcode,
      image: imageShortcode,
      state: "failed",
      error: "device offline",
    });
    await reportRunTargetDeviceWork(ctx.db, {
      run: runShortcode,
      image: imageShortcode,
      state: "failed",
      error: "device offline",
    });
    const [row] = await getDb(ctx.db)
      .select({
        deviceWorkState: photoRunImage.deviceWorkState,
        deviceWorkAttempts: photoRunImage.deviceWorkAttempts,
        deviceWorkError: photoRunImage.deviceWorkError,
      })
      .from(photoRunImage);
    expect(row?.deviceWorkState).toBe("failed");
    expect(row?.deviceWorkAttempts).toBe(1);
    expect(row?.deviceWorkError).toBe("device offline");
    expect(await getRunWorkProgress(ctx.db, runShortcode)).toMatchObject({
      current: { total: 1, processed: 1, failures: 1, unit: "images" },
    });
  });

  it.each([
    ["completed", { status: "completed" as const }],
    ["retired", { retiredAt: new Date() }],
  ])("ignores device work reports once a Run is %s", async (_label, patch) => {
    const database = getDb(ctx.db);
    const { runShortcode, imageShortcode } = await seedPhotoRunTarget();
    await database
      .update(runTable)
      .set(patch)
      .where(eq(runTable.shortcode, runShortcode));

    const result = await reportRunTargetDeviceWork(ctx.db, {
      run: runShortcode,
      image: imageShortcode,
      state: "failed",
      error: "late device report",
    });
    expect(result).toEqual({ recorded: false });
    const [row] = await database
      .select({
        deviceWorkState: photoRunImage.deviceWorkState,
        deviceWorkAttempts: photoRunImage.deviceWorkAttempts,
      })
      .from(photoRunImage)
      .innerJoin(runTable, eq(runTable.id, photoRunImage.runId))
      .where(eq(runTable.shortcode, runShortcode));
    expect(row).toEqual({
      deviceWorkState: null,
      deviceWorkAttempts: 0,
    });
  });

  it("still records device work reports while a photo Run is open in needs_review", async () => {
    const database = getDb(ctx.db);
    const { runShortcode, imageShortcode } = await seedPhotoRunTarget();
    await database
      .update(runTable)
      .set({ status: "needs_review" })
      .where(eq(runTable.shortcode, runShortcode));

    const result = await reportRunTargetDeviceWork(ctx.db, {
      run: runShortcode,
      image: imageShortcode,
      state: "failed",
      error: "review retry failure",
    });
    expect(result).toEqual({ recorded: true });
    const [row] = await database
      .select({
        deviceWorkState: photoRunImage.deviceWorkState,
        deviceWorkError: photoRunImage.deviceWorkError,
        deviceWorkAttempts: photoRunImage.deviceWorkAttempts,
      })
      .from(photoRunImage)
      .innerJoin(runTable, eq(runTable.id, photoRunImage.runId))
      .where(eq(runTable.shortcode, runShortcode));
    expect(row).toEqual({
      deviceWorkState: "failed",
      deviceWorkError: "review retry failure",
      deviceWorkAttempts: 1,
    });
  });

  it("refuses device work reports for a soft-deleted Run without mutating targets", async () => {
    const database = getDb(ctx.db);
    const { runShortcode, imageShortcode } = await seedPhotoRunTarget();
    await database
      .update(runTable)
      .set({ deletedAt: new Date() })
      .where(eq(runTable.shortcode, runShortcode));

    await expect(
      reportRunTargetDeviceWork(ctx.db, {
        run: runShortcode,
        image: imageShortcode,
        state: "failed",
        error: "late device report",
      }),
    ).rejects.toThrow(/Run not found/);
    const [row] = await database
      .select({
        deviceWorkState: photoRunImage.deviceWorkState,
        deviceWorkAttempts: photoRunImage.deviceWorkAttempts,
      })
      .from(photoRunImage)
      .innerJoin(runTable, eq(runTable.id, photoRunImage.runId))
      .where(eq(runTable.shortcode, runShortcode));
    expect(row).toEqual({
      deviceWorkState: null,
      deviceWorkAttempts: 0,
    });
  });
});
