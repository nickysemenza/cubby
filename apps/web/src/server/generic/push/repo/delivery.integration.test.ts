import { randomUUID } from "node:crypto";

import { userId, type LedgerPartyId } from "@cubby/schemas/identifiers";
import { moneyToMinor } from "@cubby/schemas/values/money";
import { eq } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { expect, it } from "vite-plus/test";

import {
  createPurchaseEventRecord,
  updatePurchaseEventRecords,
} from "~/domains/financial-transaction/server/repo/purchase-event-mutations";
import { ensureRun } from "~/domains/run/server/repo/ensure-run";
import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import { session, user } from "~/server/db/auth.schema";
import { getDb } from "~/server/db/helpers/core";
import { deviceAlertDelivery, deviceInstall } from "~/server/db/schema";
import { logAuditEntries } from "~/server/generic/audit-log/repo/audit-log";

import { SHIPMENT_MILESTONE_KEY_PREFIX } from "./admission";
import type { ApnsTransport } from "./apns";
import { dispatchBackgroundAlerts } from "./delivery";

const ctx = withTestDb();

const SHOP = "Synthetic lantern shop";
const ITEM = "Synthetic brass lantern";

async function memberWithPhone(name: string, login: string, token: string) {
  const memberUserId = userId.parse(login);
  const sessionId = randomUUID();
  await getDb(ctx.db)
    .insert(user)
    .values({ id: memberUserId, name, email: `${login}@example.test` })
    .onConflictDoNothing();
  await getDb(ctx.db)
    .insert(session)
    .values({
      id: sessionId,
      token: randomUUID(),
      userId: memberUserId,
      expiresAt: new Date(Date.now() + 86_400_000),
      updatedAt: new Date(),
    });
  const party = await insertFieldsFixture(ctx.db, "ledgerParty", {
    name,
    kind: "member",
    userId: memberUserId,
  });
  const phone = await insertFieldsFixture(ctx.db, "device", {
    name: `${name} phone`,
    platform: "ios",
    ledgerPartyId: party.id,
  });
  const install = await insertFieldsFixture(ctx.db, "deviceInstall", {
    deviceId: phone.id,
    installationId: randomUUID(),
  });
  const generation = randomUUID();
  const pushToken = token.repeat(64);
  await getDb(ctx.db)
    .update(deviceInstall)
    .set({
      backgroundAlerts: true,
      pushRegistration: {
        token: pushToken,
        userId: memberUserId,
        sessionId,
        generation,
        environment: "development",
        appIdentity: "production",
      },
    })
    .where(eq(deviceInstall.id, install.id));
  return { party, installId: install.id, generation, pushToken };
}

async function household() {
  const buyer = await memberWithPhone("Robin Synthetic", ctx.actor.userId, "a");
  const other = await memberWithPhone("Sam Synthetic", "synthetic-other", "b");
  const shop = await insertFieldsFixture(ctx.db, "vendor", { name: SHOP });
  const runId = await ensureRun(ctx.db, ctx.actor, {
    purpose: "maintenance",
    trigger: "manual",
    execution: false,
  });
  const order = (displayLabel: string, purchaser: LedgerPartyId | null) =>
    createPurchaseEventRecord(ctx.db, "purchase", {
      vendorId: shop.id,
      displayLabel,
      date: "2026-12-01",
      statedTotal: moneyToMinor(42),
      purchaserOverrideId: purchaser,
    });
  const assign = (id: string, purchaserOverrideId: LedgerPartyId) =>
    updatePurchaseEventRecords(
      ctx.db,
      "purchase",
      [{ id, values: { purchaserOverrideId } }],
      ctx.actor,
    );
  const admit = (
    entityKind: "purchase" | "expense" | "shipment" | "task",
    ids: readonly string[],
  ) =>
    logAuditEntries(
      ctx.db,
      { ...ctx.actor, runId },
      ids.map((entityId) => ({
        entityKind,
        entityId,
        action: "create" as const,
      })),
    );

  const key = await crypto.subtle.generateKey(
    { name: "ECDSA", namedCurve: "P-256" },
    true,
    ["sign"],
  );
  const der = Buffer.from(
    await crypto.subtle.exportKey("pkcs8", key.privateKey),
  ).toString("base64");
  const credentials = {
    keyId: "SYNTHPUSH1",
    teamId: "SYNTHPUSH1",
    privateKey: `-----BEGIN PRIVATE KEY-----\n${der}\n-----END PRIVATE KEY-----`,
  };
  /** Makes every pending row due, dispatches once, and returns what each phone was sent. */
  const dispatch = async (status = 200) => {
    await getDb(ctx.db)
      .update(deviceAlertDelivery)
      .set({ availableAt: new Date(0) });
    const sent: { to: "buyer" | "other"; collapseId: string; body: string }[] =
      [];
    const transport: ApnsTransport = async (request) => {
      sent.push({
        to: request.pushToken === buyer.pushToken ? "buyer" : "other",
        collapseId: request.headers["apns-collapse-id"]!,
        body: request.body,
      });
      return { status, reason: status === 200 ? null : "ServiceUnavailable" };
    };
    await dispatchBackgroundAlerts(ctx.db, { transport, credentials });
    return {
      buyer: sent.filter((push) => push.to === "buyer"),
      other: sent.filter((push) => push.to === "other"),
    };
  };
  const unsettled = async () =>
    (
      await getDb(ctx.db)
        .select({ acceptedAt: deviceAlertDelivery.acceptedAt })
        .from(deviceAlertDelivery)
    ).filter((row) => row.acceptedAt === null).length;
  return { buyer, other, order, assign, admit, dispatch, unsettled };
}

it("tells only the buyer about an order, and both when nobody knows whose it is", async () => {
  const { buyer, order, assign, admit, dispatch, unsettled } =
    await household();
  const bought = await order("Synthetic buyer order", null);
  await admit("purchase", [bought.id]);
  // Learned after the order was admitted to both phones.
  await assign(bought.id, buyer.party.id);
  expect(await unsettled()).toBe(2);
  const first = await dispatch();
  expect(first.buyer).toHaveLength(1);
  expect(JSON.parse(first.buyer[0]!.body)).toMatchObject({
    entity: "purchase",
    entityId: bought.shortcode,
  });
  expect(first.other).toEqual([]);
  expect(await unsettled()).toBe(0);

  const unknown = await order("Synthetic unknown order", null);
  await admit("purchase", [unknown.id]);
  const second = await dispatch();
  for (const phone of [second.buyer, second.other])
    expect(phone.map((push) => JSON.parse(push.body).entityId)).toEqual([
      unknown.shortcode,
    ]);
});

it("counts and names only the kept records of a mixed batch, on each attempt", async () => {
  const { buyer, other, order, assign, admit, dispatch, unsettled } =
    await household();
  const mine = await order("Synthetic buyer order", buyer.party.id);
  const theirs = await order("Synthetic other order", other.party.id);
  const unknown = await order("Synthetic unknown order", null);
  const line = await createPurchaseEventRecord(ctx.db, "expense", {
    purchaseId: theirs.id,
    name: ITEM,
    date: "2026-12-01",
    cost: moneyToMinor(42),
    costType: "materials",
    trade: "other",
    economicRole: "vendor",
    lineBasis: "item_line",
    lineKind: "principal",
  });
  await admit("purchase", [mine.id, theirs.id, unknown.id]);
  await admit("expense", [line.id]);

  const refused = await dispatch(503);
  expect(refused.buyer).toHaveLength(1);
  const digest = JSON.parse(refused.buyer[0]!.body);
  expect(digest.aps.alert.title).toBe("Cubby added 2 results");
  expect(digest.aps.alert.body).toContain("Synthetic buyer order");
  expect(digest.aps.alert.body).toContain("Synthetic unknown order");
  expect(refused.buyer[0]!.body).not.toContain("Synthetic other order");
  expect(refused.other[0]!.body).not.toContain("Synthetic buyer order");
  expect(await unsettled()).toBe(8);

  await assign(unknown.id, other.party.id);
  const retried = await dispatch();
  expect(retried.buyer).toHaveLength(1);
  expect(retried.buyer[0]!.collapseId).toBe(refused.buyer[0]!.collapseId);
  expect(JSON.parse(retried.buyer[0]!.body)).toMatchObject({
    aps: { alert: { title: "Added Purchase" } },
    entityId: mine.shortcode,
  });
  expect(JSON.parse(retried.other[0]!.body).aps.alert.title).toBe(
    "Cubby added 2 results",
  );
  expect(await unsettled()).toBe(0);
});

it("tells the other member only that the buyer's package was delivered", async () => {
  const { buyer, other, order, dispatch, unsettled } = await household();
  const carrier = await insertFieldsFixture(ctx.db, "vendor", {
    name: "Synthetic carrier",
  });
  const bought = await order("Synthetic buyer order", buyer.party.id);
  await createPurchaseEventRecord(ctx.db, "expense", {
    purchaseId: bought.id,
    name: ITEM,
    date: "2026-12-01",
    cost: moneyToMinor(42),
    costType: "materials",
    trade: "other",
    economicRole: "vendor",
    lineBasis: "item_line",
    lineKind: "principal",
  });
  const box = await insertFieldsFixture(ctx.db, "shipment", {
    name: "Synthetic box",
    purchaseId: bought.id,
    carrierId: carrier.id,
  });
  const milestone = (kind: "out_for_delivery" | "delayed" | "delivered") =>
    getDb(ctx.db)
      .insert(deviceAlertDelivery)
      .values(
        [buyer, other].map((member) => ({
          deviceId: member.installId,
          auditId: randomUUID(),
          creationKey: `${SHIPMENT_MILESTONE_KEY_PREFIX}${box.id}:${kind}`,
          registration: member.generation,
          batchId: randomUUID(),
        })),
      );

  for (const kind of ["out_for_delivery", "delayed"] as const) {
    await milestone(kind);
    const sent = await dispatch();
    expect(sent.buyer).toHaveLength(1);
    expect(sent.buyer[0]!.body).toContain(ITEM);
    expect(sent.other).toEqual([]);
    expect(await unsettled()).toBe(0);
  }

  await milestone("delivered");
  const sent = await dispatch();
  expect(JSON.parse(sent.buyer[0]!.body)).toMatchObject({
    entity: "shipment",
    entityId: box.shortcode,
  });
  for (const detail of [SHOP, ITEM])
    expect(sent.buyer[0]!.body).toContain(detail);
  expect(sent.other).toHaveLength(1);
  // The whole payload: nothing beyond whose package it is.
  expect(JSON.parse(sent.other[0]!.body)).toEqual({
    aps: {
      alert: {
        title: "Delivered",
        body: "A package for Robin was delivered",
      },
      sound: "default",
    },
  });
  for (const secret of [
    SHOP,
    ITEM,
    carrier.name,
    box.shortcode,
    bought.shortcode,
    box.id,
  ])
    expect(sent.other[0]!.body + sent.other[0]!.collapseId).not.toContain(
      secret,
    );
});

it("tells a task's assignee, and both members when it has none", async () => {
  const { buyer, admit, dispatch } = await household();
  const task = (name: string, assigneeId: LedgerPartyId | null) =>
    insertFieldsFixture(ctx.db, "task", { name, trade: "other", assigneeId });
  const assigned = await task("Synthetic assigned task", buyer.party.id);
  await admit("task", [assigned.id]);
  const first = await dispatch();
  expect(first.buyer).toHaveLength(1);
  expect(first.buyer[0]!.body).toContain("Synthetic assigned task");
  expect(first.other).toEqual([]);

  const open = await task("Synthetic open task", null);
  await admit("task", [open.id]);
  const second = await dispatch();
  expect(second.buyer).toHaveLength(1);
  expect(second.other).toHaveLength(1);
});
