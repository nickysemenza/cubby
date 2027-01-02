import { randomUUID } from "node:crypto";

import { testShortcode } from "@cubby/schemas/testing";
import { eq, sql } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { retainedMailFixture } from "~/domains/purchase-import/server/operations/order-import.fixtures";
import { ensureRun } from "~/domains/run/server/repo/ensure-run";
import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import { insertAndReturn } from "~/server/db/helpers/crud";
import { auditLog } from "~/server/db/schema";
import { listAuditLog } from "~/server/generic/audit-log/operations/audit-log.server";
import {
  createProductFixture as createProduct,
  makeProductInput,
} from "~/server/testing/repo.fixtures";

/**
 * `getAuditLog` filters by `channel` and a `createdAtFrom`/
 * `createdAtTo` window on top of the existing entityKind/entityId/cursor
 * filters. Rows are inserted directly against the `auditLog` table (rather
 * than through `logAuditEntry`) so each test can pin an exact `createdAt` —
 * `logAuditEntry` always stamps `defaultNow()`.
 */
describe("getAuditLog — channel + time window", () => {
  const ctx = withTestDb();

  it("shows stored USD cents as dollars and preserves legacy dollar numbers and explicit minor fields", async () => {
    const { logAuditEntries } = await import("./audit-log");
    const vendor = await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic supplies",
    });
    const purchase = await insertWithShortcode(ctx.db, "purchase", {
      vendorId: vendor.id,
      date: "2026-01-15",
    });
    await logAuditEntries(ctx.db, ctx.actor, [
      {
        entityKind: "purchase",
        entityId: purchase.id,
        action: "update",
        changes: {
          statedTotal: { from: "-1203", to: "0" },
          sourceStatedTotalMinor: { from: "-1400", to: "0" },
        },
      },
      {
        entityKind: "purchase",
        entityId: purchase.id,
        action: "update",
        changes: { statedTotal: { from: null, to: 12.03 } },
      },
    ]);
    const result = await listAuditLog(ctx.db, {
      entityKind: "purchase",
      entityId: purchase.shortcode,
      limit: 10,
    });
    expect(result.entries.map((e) => e.changes)).toEqual(
      expect.arrayContaining([
        {
          statedTotal: { from: -12.03, to: 0 },
          sourceStatedTotalMinor: { from: "-1400", to: "0" },
        },
        { statedTotal: { from: null, to: 12.03 } },
      ]),
    );
  });

  it("routes unknown and mismatched public audit subjects to an empty result", async () => {
    const record = await createProduct(
      ctx.db,
      makeProductInput({ name: "Audit subject fixture" }),
      ctx.actor,
    );
    const listed = await listAuditLog(ctx.db, {
      entityKind: "product",
      entityId: record.id,
      limit: 50,
    });
    expect(listed.entries.length).toBeGreaterThan(0);
    expect(
      await listAuditLog(ctx.db, {
        entityKind: "ingredient",
        entityId: record.id,
        limit: 50,
      }),
    ).toEqual({ entries: [] });
    expect(
      await listAuditLog(ctx.db, {
        entityId: testShortcode("product", "missing-audit-subject"),
        limit: 50,
      }),
    ).toEqual({ entries: [] });
  });

  it("keeps write sources on single and batched changes without guessing for older API edits", async () => {
    const { logAuditEntry, logAuditEntries } = await import("./audit-log");
    const vendor = await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic audit vendor",
    });
    const event = {
      entityKind: "vendor",
      entityId: vendor.id,
      action: "update",
      changes: { name: { from: "Synthetic", to: "Synthetic shop" } },
    } as const;
    const actor = { ...ctx.actor, channel: "api" as const };
    await logAuditEntry(ctx.db, actor, event);
    await logAuditEntry(ctx.db, { ...actor, writeSource: "pi_repair" }, event);
    await logAuditEntries(ctx.db, { ...actor, writeSource: "capture" }, [
      event,
      event,
    ]);
    await logAuditEntry(
      ctx.db,
      { ...actor, writeSource: "repair_undo" },
      event,
    );
    const list = await listAuditLog(ctx.db, {
      entityKind: "vendor",
      entityId: vendor.shortcode,
      channel: "api",
      limit: 10,
    });
    const repairs = await listAuditLog(ctx.db, {
      entityId: vendor.shortcode,
      writeSource: ["pi_repair", "repair_undo"],
      limit: 10,
    });
    expect(
      repairs.entries
        .map((row) => row.writeSource)
        .sort((a, b) => String(a).localeCompare(String(b))),
    ).toEqual(["pi_repair", "repair_undo"]);
    expect(
      list.entries
        .map((row) => row.writeSource)
        .sort((a, b) => String(a).localeCompare(String(b))),
    ).toEqual(["capture", "capture", null, "pi_repair", "repair_undo"]);
    expect(
      list.entries.every(
        (row) =>
          row.userId === actor.userId &&
          row.changes?.name?.to === "Synthetic shop",
      ),
    ).toBe(true);
  });

  it("keeps the client's reported name on single and batched changes", async () => {
    const { logAuditEntry, logAuditEntries } = await import("./audit-log");
    const vendor = await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic client vendor",
    });
    const event = {
      entityKind: "vendor",
      entityId: vendor.id,
      action: "update",
      changes: { name: { from: "Synthetic", to: "Synthetic shop" } },
    } as const;
    const named = {
      ...ctx.actor,
      channel: "mcp" as const,
      clientName: "synthetic-client/1.0",
    };
    await logAuditEntry(ctx.db, named, event);
    await logAuditEntries(ctx.db, named, [event]);
    await logAuditEntry(ctx.db, { ...named, clientName: null }, event);
    const { entries } = await listAuditLog(ctx.db, {
      entityId: vendor.shortcode,
      channel: "mcp",
      limit: 10,
    });
    const names = entries.map(({ clientName }) => clientName);
    expect(names).toHaveLength(3);
    expect(names.filter((name) => name === "synthetic-client")).toHaveLength(2);
    expect(names).toContain(null);
  });

  it("shows a paid mail retry receipt only to the mailbox owner", async () => {
    const owner = await insertWithShortcode(ctx.db, "ledgerParty", {
      kind: "member",
      name: "Synthetic mailbox owner",
      userId: ctx.actor.userId,
    });
    const other = await insertWithShortcode(ctx.db, "ledgerParty", {
      kind: "member",
      name: "Synthetic other member",
    });
    const mail = await retainedMailFixture(ctx.db, {
      ledgerPartyId: owner.id,
      messageId: "synthetic-private-retry",
      checksum: "a".repeat(64),
    });
    await insertAndReturn(ctx.db, auditLog, {
      entityKind: "email",
      entityId: mail.emailId,
      action: "update",
      channel: "system",
      userId: ctx.actor.userId,
      provenance: {
        scope: { kind: "ask-retry", key: "synthetic-paid-quote" },
        version: 0,
        rule: "paid-retry-under-one-dollar",
        inputs: ["synthetic-ask"],
      },
    });
    const filter = { entityKind: "email", limit: 50 } as const;
    expect((await listAuditLog(ctx.db, filter, owner)).entries).toMatchObject([
      { provenance: { rule: "paid-retry-under-one-dollar" } },
    ]);
    expect(await listAuditLog(ctx.db, filter, other)).toEqual({
      entries: [],
    });
    expect(await listAuditLog(ctx.db, filter)).toEqual({ entries: [] });
  });
});

// A creation receipt and its pending alert must commit or roll back together.
describe("background result alerts", () => {
  const ctx = withTestDb();

  it("admits unattended creations once, excludes interactive writes, and preserves rollback", async () => {
    const { createRepoEntity } = await import("tooling/factories/repo");
    const { getDb, withTransactionDatabase } =
      await import("~/server/db/helpers/core");
    const { deviceAlertDelivery, deviceInstall, run } =
      await import("~/server/db/schema");
    const { logAuditEntry } =
      await import("~/server/generic/audit-log/repo/audit-log");
    const { resolveOrThrow } =
      await import("~/server/generic/shortcode/repo/shortcode-resolver");
    const { session } = await import("~/server/db/auth.schema");
    const sessionId = randomUUID();
    await getDb(ctx.db)
      .insert(session)
      .values({
        id: sessionId,
        token: randomUUID(),
        userId: ctx.actor.userId,
        expiresAt: new Date(Date.now() + 86400_000),
        updatedAt: new Date(),
      });
    const owner = await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Alert member",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const phone = await insertWithShortcode(ctx.db, "device", {
      name: "Alert phone",
      platform: "ios",
      ledgerPartyId: owner.id,
    });
    const install = await insertWithShortcode(ctx.db, "deviceInstall", {
      deviceId: phone.id,
      installationId: randomUUID(),
    });
    await getDb(ctx.db)
      .update(deviceInstall)
      .set({
        backgroundAlerts: true,
        pushRegistration: {
          token: "a".repeat(64),
          userId: ctx.actor.userId,
          sessionId,
          generation: randomUUID(),
          environment: "development",
          appIdentity: "production",
        },
      })
      .where(eq(deviceInstall.id, install.id));
    const discoveryRunId = await ensureRun(ctx.db, ctx.actor, {
      purpose: "mail_discovery",
      trigger: "manual",
      execution: false,
      input: {
        mailboxId: "synthetic-alert-mailbox",
        scopedQueries: [],
        executionPolicy: "import",
      },
    });
    const runId = await ensureRun(ctx.db, ctx.actor, {
      purpose: "mail_import",
      trigger: "discovery",
      parentRunId: discoveryRunId,
      execution: false,
    });
    await getDb(ctx.db)
      .update(run)
      .set({ trigger: "discovery" })
      .where(eq(run.id, runId));
    const unattended = {
      ...ctx,
      actor: { ...ctx.actor, runId, channel: "mcp" as const },
    };
    const task = await createRepoEntity(unattended, "task", {
      name: "Background household task",
      trade: "other",
    });
    const taskId = await resolveOrThrow(ctx.db, "task", task.output.id);
    await createRepoEntity(ctx, "task", {
      name: "Interactive household task",
      trade: "other",
    });
    await logAuditEntry(ctx.db, unattended.actor, {
      entityKind: "task",
      entityId: taskId,
      action: "create",
    });
    const pending = () =>
      getDb(ctx.db)
        .select()
        .from(deviceAlertDelivery)
        .where(eq(deviceAlertDelivery.deviceId, install.id));
    const initialPending = await pending();
    expect(initialPending).toHaveLength(1);
    const first = initialPending[0]!;
    expect(first.availableAt.getTime() - first.createdAt.getTime()).toBe(
      120_000,
    );
    await expect(
      withTransactionDatabase(ctx.db, async (tx) => {
        await createRepoEntity({ ...unattended, db: tx }, "task", {
          name: "Rolled back task",
          trade: "other",
        });
        throw new Error("synthetic rollback");
      }),
    ).rejects.toThrow("synthetic rollback");
    expect(await pending()).toHaveLength(1);
    await getDb(ctx.db)
      .update(run)
      .set({ trigger: "foreground" })
      .where(eq(run.id, runId));
    await createRepoEntity(unattended, "task", {
      name: "Foreground import task",
      trade: "other",
    });
    expect(await pending()).toHaveLength(1);
    await getDb(ctx.db)
      .update(run)
      .set({ trigger: "manual" })
      .where(eq(run.id, runId));
    await createRepoEntity(unattended, "task", {
      name: "Interactive agent task",
      trade: "other",
    });
    expect(await pending()).toHaveLength(1);
    await getDb(ctx.db)
      .update(run)
      .set({ trigger: "discovery" })
      .where(eq(run.id, runId));
    for (const parent of [
      { purpose: "ai_suggest", trigger: "manual" },
      { purpose: "mail_discovery", trigger: "foreground" },
      { purpose: "mail_discovery", trigger: "backfill" },
    ] as const) {
      await getDb(ctx.db)
        .update(run)
        .set(parent)
        .where(eq(run.id, discoveryRunId));
      await createRepoEntity(unattended, "task", {
        name: "Interactive ancestry task",
        trade: "other",
      });
      expect(await pending()).toHaveLength(1);
    }
    await getDb(ctx.db)
      .update(run)
      .set({ purpose: "mail_discovery", trigger: "manual" })
      .where(eq(run.id, discoveryRunId));

    const { dispatchBackgroundAlerts } =
      await import("~/server/generic/push/repo/delivery");
    const key = await crypto.subtle.generateKey(
      { name: "ECDSA", namedCurve: "P-256" },
      true,
      ["sign"],
    );
    const der = new Uint8Array(
      await crypto.subtle.exportKey("pkcs8", key.privateKey),
    );
    const credentials = {
      keyId: "SYNTHPUSH1",
      teamId: "SYNTHPUSH1",
      privateKey: `-----BEGIN PRIVATE KEY-----\n${btoa(String.fromCharCode(...der))}\n-----END PRIVATE KEY-----`,
    };
    const sent: string[] = [];
    const transport: import("~/server/generic/push/repo/apns").ApnsTransport =
      async (request) => {
        sent.push(request.headers["apns-collapse-id"]!);
        expect(JSON.parse(request.body).aps.alert.body).toContain(
          "Background household task",
        );
        return sent.length === 1
          ? { status: 503, reason: "ServiceUnavailable" }
          : { status: 200, reason: null };
      };
    await dispatchBackgroundAlerts(ctx.db, { transport, credentials });
    expect(sent).toHaveLength(0);
    await getDb(ctx.db)
      .update(deviceAlertDelivery)
      .set({ availableAt: new Date(0) })
      .where(eq(deviceAlertDelivery.deviceId, install.id));
    await Promise.all([
      dispatchBackgroundAlerts(ctx.db, { transport, credentials }),
      dispatchBackgroundAlerts(ctx.db, { transport, credentials }),
    ]);
    expect(sent).toHaveLength(1);
    expect((await pending())[0]!.acceptedAt).toBeNull();
    await getDb(ctx.db)
      .update(deviceAlertDelivery)
      .set({ availableAt: new Date(0) })
      .where(eq(deviceAlertDelivery.deviceId, install.id));
    await dispatchBackgroundAlerts(ctx.db, { transport, credentials });
    expect(sent).toHaveLength(2);
    expect(sent[1]).toBe(sent[0]);
    expect((await pending())[0]!.acceptedAt).not.toBeNull();

    const { registerDevicePush, endDevicePush } =
      await import("~/domains/device/server/repo/device-push");
    const { sendDeviceAlert } =
      await import("~/server/generic/push/repo/delivery");
    const installActor = {
      ...ctx.actor,
      deviceId: phone.id,
      deviceInstallId: install.id,
    };
    await createRepoEntity(unattended, "task", {
      name: "Next background task",
      trade: "other",
    });
    await registerDevicePush(ctx.db, installActor, sessionId, {
      token: "b".repeat(64),
      environment: "development",
      appIdentity: "production",
      enabled: true,
    });
    expect((await pending()).filter((row) => !row.acceptedAt)).toHaveLength(1);
    await sendDeviceAlert(
      ctx.db,
      install.id,
      { aps: { alert: "Synthetic race" } },
      randomUUID(),
      {
        credentials,
        transport: async () => {
          await registerDevicePush(ctx.db, installActor, sessionId, {
            token: "c".repeat(64),
            environment: "development",
            appIdentity: "production",
            enabled: true,
          });
          return { status: 410, reason: "Unregistered" };
        },
      },
    );
    const [rotated] = await getDb(ctx.db)
      .select()
      .from(deviceInstall)
      .where(eq(deviceInstall.id, install.id));
    expect(
      (
        await import("@cubby/schemas/device-fields")
      ).devicePushRegistration.parse(rotated!.pushRegistration).token,
    ).toBe("c".repeat(64));
    expect(rotated!.backgroundAlerts).toBe(true);
    const { readDeviceInstallById } =
      await import("~/domains/device/server/repo/device-install");
    expect(
      JSON.stringify(await readDeviceInstallById(ctx.db, install.id)),
    ).not.toContain("c".repeat(64));
    await endDevicePush(ctx.db, installActor);
    expect((await pending()).filter((row) => !row.acceptedAt)).toHaveLength(0);

    await registerDevicePush(ctx.db, installActor, sessionId, {
      token: "c".repeat(64),
      environment: "development",
      appIdentity: "production",
      enabled: true,
    });
    const { moneyToMinor } = await import("@cubby/schemas/values/money");
    const { logAuditEntries } =
      await import("~/server/generic/audit-log/repo/audit-log");
    const vendor = await insertWithShortcode(ctx.db, "vendor", {
      name: "Grouped shop",
    });
    const purchase = await insertWithShortcode(ctx.db, "purchase", {
      vendorId: vendor.id,
      date: "2024-01-15",
      statedTotal: moneyToMinor(42),
    });
    const expense = await insertWithShortcode(ctx.db, "expense", {
      name: "Grouped item",
      lineKind: "principal",
      costType: "materials",
      trade: "other",
      date: "2024-01-15",
      purchaseId: purchase.id,
      cost: moneyToMinor(42),
    });
    await logAuditEntries(ctx.db, unattended.actor, [
      { entityKind: "purchase", entityId: purchase.id, action: "create" },
      { entityKind: "expense", entityId: expense.id, action: "create" },
    ]);
    await getDb(ctx.db)
      .update(deviceAlertDelivery)
      .set({ availableAt: new Date(0) })
      .where(eq(deviceAlertDelivery.deviceId, install.id));
    let groupedSends = 0;
    await dispatchBackgroundAlerts(ctx.db, {
      credentials,
      transport: async (request) => {
        const payload = JSON.parse(request.body);
        expect(payload.entity).toBe("purchase");
        expect(payload.entityId).toBe(purchase.shortcode);
        expect(payload.aps.alert.title).toBe("Added Purchase");
        expect(payload.aps.alert.body).toContain("42");
        groupedSends++;
        return { status: 200, reason: null };
      },
    });
    expect(groupedSends).toBe(1);
    const extra = await insertWithShortcode(ctx.db, "expense", {
      name: "Later item",
      lineKind: "principal",
      costType: "materials",
      trade: "other",
      date: "2024-01-15",
      purchaseId: purchase.id,
      cost: moneyToMinor(5),
    });
    await logAuditEntries(ctx.db, unattended.actor, [
      { entityKind: "expense", entityId: extra.id, action: "create" },
    ]);
    await getDb(ctx.db)
      .update(deviceAlertDelivery)
      .set({ availableAt: new Date(0) })
      .where(eq(deviceAlertDelivery.deviceId, install.id));
    await dispatchBackgroundAlerts(ctx.db, {
      credentials,
      transport: async (request) => {
        const payload = JSON.parse(request.body);
        expect(payload.entityId).toBe(purchase.shortcode);
        expect(payload.aps.alert.title).toBe("Added to Purchase");
        groupedSends++;
        return { status: 200, reason: null };
      },
    });
    expect(groupedSends).toBe(2);

    for (const purpose of ["maintenance", "connection_discovery"] as const) {
      const backgroundRunId = await ensureRun(ctx.db, ctx.actor, {
        purpose,
        trigger: "manual",
        execution: false,
      });
      const before = (await pending()).length;
      await createRepoEntity(
        { ...ctx, actor: { ...ctx.actor, runId: backgroundRunId } },
        "task",
        { name: "Manually launched background result", trade: "other" },
      );
      expect(await pending()).toHaveLength(before + 1);
    }
  });

  it("pages microsecond-separated AuditLog rows in the same millisecond without skipping while keeping 3-digit entryKey", async () => {
    const { decodeAuditCursor, encodeAuditCursor } =
      await import("./audit-log");
    const { getDb } = await import("~/server/db/helpers/core");
    const vendor = await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic microsecond audit vendor",
    });

    const idHigh = "00000000-0000-4000-8000-000000000003";
    const idMid = "00000000-0000-4000-8000-000000000002";
    const idLow = "00000000-0000-4000-8000-000000000001";

    await getDb(ctx.db)
      .insert(auditLog)
      .values(
        [idHigh, idMid, idLow].map((id) => ({
          id,
          entityKind: "vendor" as const,
          entityId: vendor.id,
          action: "update" as const,
          userId: ctx.actor.userId,
          channel: "web" as const,
        })),
      );
    await getDb(ctx.db).execute(sql`
      UPDATE "AuditLog"
      SET "createdAt" = CASE id
        WHEN ${idHigh}::uuid THEN '2026-05-01T12:00:00.123789'::timestamp
        WHEN ${idMid}::uuid  THEN '2026-05-01T12:00:00.123456'::timestamp
        WHEN ${idLow}::uuid  THEN '2026-05-01T12:00:00.123456'::timestamp
      END
      WHERE id IN (${idHigh}::uuid, ${idMid}::uuid, ${idLow}::uuid)
    `);

    const seenIds: string[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 5; page++) {
      const result = await listAuditLog(ctx.db, {
        entityKind: "vendor",
        entityId: vendor.shortcode,
        limit: 1,
        cursor,
      });
      for (const entry of result.entries) {
        const decodedKey = decodeAuditCursor(entry.entryKey);
        // Optimistic-concurrency entryKey must remain 3-digit JS Date ISO.
        expect(entry.entryKey).toBe(
          encodeAuditCursor({
            id: decodedKey.id,
            createdAt: entry.createdAt,
          }),
        );
        expect(decodedKey.createdAtIso).toBe("2026-05-01T12:00:00.123Z");
        seenIds.push(decodedKey.id);
      }
      if (!result.nextCursor) break;
      cursor = result.nextCursor;
    }

    expect(seenIds).toEqual([idHigh, idMid, idLow]);
  });
});
