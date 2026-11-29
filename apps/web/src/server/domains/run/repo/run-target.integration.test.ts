import {
  imageId as parseImageId,
  runEntityId,
} from "@cubby/schemas/identifiers";
import { runSummary } from "@cubby/schemas/run";
import { and, eq } from "drizzle-orm";
import { withTestDb } from "tooling/test-setup";
import { describe, expect, it } from "vitest";

import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import { getDb } from "~/server/db/helpers/core";
import { relationalSql } from "~/server/db/helpers/relational-sql";
import { aiUsage, auditLog, photoRunImage } from "~/server/db/schema";
import { createPurchaseEventRecord } from "~/server/domains/financial-transaction/repo/purchase-event-mutations";
import { startPhotoInventoryRun } from "~/server/domains/photo-import/repo/run/photo-run";
import { startImportRunFixture } from "~/server/domains/purchase-import/service/import-run.fixtures";
import { runHandlers } from "~/server/domains/run/operations/run.server";
import { getRunWorkProgress } from "~/server/domains/run/repo/work-progress";
import { systemPrincipal } from "~/server/http/authenticate";
import { requireActor } from "~/server/http/request-context";
import { createTestRequestContext } from "~/server/testing/request-context";

import {
  listRuns,
  reportRunTargetDeviceWork,
  resolvePurchaseImportTarget,
} from "./run-target";

describe("purchase import run target resolution", () => {
  const ctx = withTestDb();

  it("resolves a Purchase shortcode to the mutation run target", async () => {
    const party = await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Import target test member",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const vendor = await insertWithShortcode(ctx.db, "vendor", {
      name: `Import target vendor ${crypto.randomUUID()}`,
      website: "https://shop.example.test",
      browserDomains: ["shop.example.test"],
    });
    const account = await insertWithShortcode(ctx.db, "vendorAccount", {
      vendorId: vendor.id,
      ledgerPartyId: party.id,
    });
    const run = await startImportRunFixture(ctx.db, {
      ledgerPartyId: party.id,
      vendorAccountId: account.id,
    });
    const purchase = await createPurchaseEventRecord(ctx.db, "purchase", {
      vendorId: vendor.id,
      date: "2026-09-20",
      displayLabel: "Imported target purchase",
    });
    await getDb(ctx.db)
      .insert(auditLog)
      .values({
        runId: run.id,
        entityKind: "purchase",
        entityId: purchase.id,
        action: "create",
        changes: { displayLabel: { from: null, to: null } },
        userId: ctx.actor.userId,
        channel: "mcp",
      });
    const untouchedVendor = await insertWithShortcode(ctx.db, "vendor", {
      name: `Untouched target vendor ${crypto.randomUUID()}`,
      website: "https://other.example.test",
      browserDomains: ["other.example.test"],
    });
    const untouchedAccount = await insertWithShortcode(
      ctx.db,
      "vendorAccount",
      {
        vendorId: untouchedVendor.id,
        ledgerPartyId: party.id,
      },
    );
    await startImportRunFixture(ctx.db, {
      ledgerPartyId: party.id,
      vendorAccountId: untouchedAccount.id,
    });

    const targetId = await resolvePurchaseImportTarget(
      ctx.db,
      purchase.shortcode,
    );
    const [mutation] = await getDb(ctx.db)
      .select({ runId: auditLog.runId })
      .from(auditLog)
      .where(
        and(
          eq(auditLog.entityKind, "purchase"),
          eq(auditLog.entityId, targetId!),
        ),
      );

    expect(targetId).toBe(purchase.id);
    expect(mutation?.runId).toBe(run.id);

    const runs = await listRuns(ctx.db, party.id, targetId!);
    expect(runs.map((row) => row.id)).toEqual([run.id]);
  });
});

// A left join with no calls is free; actual unpriced calls make the whole
// subtotal unknown, including when a priced call is present.
describe("import run summary pricing", () => {
  const ctx = withTestDb();
  it.each([
    { costs: [], expected: 0 },
    { costs: [0.125, 0.25], expected: 0.375 },
    { costs: [null], expected: 0 },
    { costs: [0.125, null], expected: 0.125 },
  ])("preserves spend for $costs", async ({ costs, expected }) => {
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
            model: "gpt-6.1-sol",
            operation: "synthetic.summary",
            runId: runEntityId.parse(run.id),
            durationMs: 1,
            transport: "gateway",
            chargedCost,
          })),
        );
    const [summary] = await listRuns(ctx.db, party.id);
    expect(summary?.chargedCost).toBe(expected);
    expect(
      runSummary.parse({
        ...summary,
        startedAt: summary!.startedAt.toISOString(),
        endedAt: summary!.endedAt?.toISOString() ?? null,
      }).chargedCost,
    ).toBe(summary!.chargedCost);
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
    const runRow = await getDb(ctx.db).query.run.findFirst({
      where: {
        RAW: (table, { eq }) => relationalSql(table, eq(table.id, run.id)),
      },
      columns: { shortcode: true },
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
    return { runShortcode: runRow!.shortcode, imageShortcode: image.shortcode };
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
});
