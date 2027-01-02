import { randomUUID } from "node:crypto";

import { entityRefKey } from "@cubby/schemas/entity";
import {
  parseShortcodeFor,
  userId,
  type LedgerPartyId,
  type PurchaseId,
  type RunId,
  type ShipmentId,
  type VendorId,
} from "@cubby/schemas/identifiers";
import { moneyToMinor } from "@cubby/schemas/values/money";
import { eq } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { expect, it, vi } from "vite-plus/test";

import {
  createPurchaseEventRecord,
  updatePurchaseEventRecords,
} from "~/domains/financial-transaction/server/repo/purchase-event-mutations";
import { loadRecordParties } from "~/domains/ledger-party/server/repo/record-party";
import { ensureRun } from "~/domains/run/server/repo/ensure-run";
import { admissionClockOffset, householdDateTime } from "~/lib/household-date";
import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import { user } from "~/server/db/auth.schema";
import { getDb } from "~/server/db/helpers/core";
import {
  deviceAlertDelivery,
  deviceInstall,
  run as runTable,
  shipmentItem,
  shipmentObservation,
  shipmentObservationCapture,
  shipmentSourceCapture,
  shipmentSourcePackage,
  shipmentTrackingLink,
} from "~/server/db/schema";
import { logAuditEntries } from "~/server/generic/audit-log/repo/audit-log";

import {
  admitRunNotice,
  admitShipmentMilestoneAlerts,
  RUN_QUESTIONS_KEY_PREFIX,
  SHIPMENT_MILESTONE_KEY_PREFIX,
} from "./admission";
import type { ApnsTransport } from "./apns";
import { dispatchBackgroundAlerts, MAX_ALERT_ATTEMPTS } from "./delivery";
import { givePhone, syntheticApnsCredentials } from "./delivery.fixtures";

const ctx = withTestDb();

const SHOP = "Synthetic lantern shop";
const ITEM = "Synthetic brass lantern";

type MemberPhone = Awaited<ReturnType<typeof memberWithPhone>>;
type SentPush = {
  to: "buyer" | "other" | "third";
  collapseId: string;
  body: string;
};

const alertTitle = (pushes: readonly SentPush[]) =>
  pushes[0] ? JSON.parse(pushes[0].body).aps.alert.title : null;
const alertSubtitle = (pushes: readonly SentPush[]) =>
  pushes[0] ? JSON.parse(pushes[0].body).aps.alert.subtitle : undefined;
const alertEntityId = (pushes: readonly SentPush[]) =>
  pushes[0] ? JSON.parse(pushes[0].body).entityId : null;

function expectDigest(
  pushes: readonly SentPush[],
  title: string,
  includes: readonly string[],
  excludes: readonly string[] = [],
) {
  expect(pushes).toHaveLength(1);
  expect(alertTitle(pushes)).toBe(title);
  for (const text of includes) expect(pushes[0]!.body).toContain(text);
  for (const text of excludes) expect(pushes[0]!.body).not.toContain(text);
}

function expectGenericDelivered(
  pushes: readonly SentPush[],
  recipient: string,
  secrets: readonly string[],
) {
  expect(pushes).toHaveLength(1);
  expect(JSON.parse(pushes[0]!.body)).toEqual({
    aps: {
      alert: {
        title: "Delivered",
        body: `A package for ${recipient} was delivered`,
      },
      sound: "default",
    },
  });
  for (const secret of secrets)
    expect(pushes[0]!.body + pushes[0]!.collapseId).not.toContain(secret);
}

const STAMP = new Date("2026-12-01T12:00:00Z");

async function addShopEvidence(
  shipmentId: ShipmentId,
  owner: MemberPhone,
  withScan = false,
) {
  const so = await insertFieldsFixture(ctx.db, "shopOrder", {
    ledgerPartyId: owner.party.id,
    shopOrderId: `syn-shop-${randomUUID().slice(0, 8)}`,
    source: "shopify",
    displayName: "#SYN",
    rawPayload: {},
  });
  const sourceKey = `shop_order:${so.shortcode}`;
  const [cap] = await getDb(ctx.db)
    .insert(shipmentSourceCapture)
    .values({
      sourceKey,
      checksum: randomUUID().replaceAll("-", "").repeat(2),
      source: {
        kind: "shop_order",
        shopOrderId: parseShortcodeFor("shopOrder", so.shortcode),
        capturedAt: STAMP.toISOString(),
        trackingNumber: "SYNTRACK001",
        carrierName: "Synthetic carrier",
        content: "{}",
      },
      shopOrderId: so.id,
      actorUserId: owner.userId,
    })
    .returning();
  const [pkg] = await getDb(ctx.db)
    .insert(shipmentSourcePackage)
    .values({
      shipmentId,
      sourceKey,
      packageKey: `pkg-${randomUUID().slice(0, 8)}`,
    })
    .returning();
  if (!withScan) return null;
  const [obs] = await getDb(ctx.db)
    .insert(shipmentObservation)
    .values({
      shipmentId,
      sourceCaptureId: cap!.id,
      sourceKey,
      sourcePackageId: pkg!.id,
      occurrenceKey: `occ-${randomUUID()}`,
      fingerprint: randomUUID(),
      event: {
        sourceEventKey: null,
        kind: "in_transit",
        time: { kind: "instant", value: STAMP.toISOString() },
        timeBasis: "stated_event",
        rawStatus: "In transit",
        location: null,
        carrierName: "Synthetic carrier",
        carrierId: null,
        trackingNumber: "SYNTRACK001",
      },
      firstSeenAt: STAMP,
      lastSeenAt: STAMP,
    })
    .returning();
  return obs!;
}

async function addEmailCapture(owner: MemberPhone) {
  const checksum = randomUUID().replaceAll("-", "").repeat(2);
  const message = await insertFieldsFixture(ctx.db, "email", {
    ledgerPartyId: owner.party.id,
    provider: "gmail",
    mailboxId: "synthetic-mailbox",
    messageId: `syn-msg-${randomUUID().slice(0, 8)}`,
    checksum,
    classification: "related",
    status: "completed",
    receivedAt: STAMP,
  });
  const [capture] = await getDb(ctx.db)
    .insert(shipmentSourceCapture)
    .values({
      sourceKey: `email:${message.id}`,
      checksum,
      source: {
        kind: "email",
        emailId: parseShortcodeFor("email", message.shortcode),
        checksum,
      },
      emailId: message.id,
      actorUserId: owner.userId,
    })
    .returning();
  return { message, capture: capture! };
}

async function memberWithPhone(name: string, login: string, token: string) {
  const memberUserId = userId.parse(login);
  await getDb(ctx.db)
    .insert(user)
    .values({ id: memberUserId, name, email: `${login}@example.test` })
    .onConflictDoNothing();
  const party = await insertFieldsFixture(ctx.db, "ledgerParty", {
    name,
    kind: "member",
    userId: memberUserId,
  });
  const phone = await givePhone(ctx.db, { party, userId: memberUserId }, token);
  return { party, userId: memberUserId, ...phone };
}

async function household() {
  const buyer = await memberWithPhone("Robin Synthetic", ctx.actor.userId, "a");
  const other = await memberWithPhone("Sam Synthetic", "synthetic-other", "b");
  const shop = await insertFieldsFixture(ctx.db, "vendor", { name: SHOP });
  const runOf = (
    purpose: Parameters<typeof ensureRun>[2]["purpose"],
    trigger: Parameters<typeof ensureRun>[2]["trigger"],
    extra: Partial<Parameters<typeof ensureRun>[2]> = {},
  ) =>
    ensureRun(ctx.db, ctx.actor, {
      purpose,
      trigger,
      execution: false,
      ...extra,
    });
  const runId = await runOf("maintenance", "manual");
  const order = (displayLabel: string, purchaser: LedgerPartyId | null) =>
    createPurchaseEventRecord(ctx.db, "purchase", {
      vendorId: shop.id,
      displayLabel,
      date: "2026-12-01",
      statedTotal: moneyToMinor(42),
      purchaserOverrideId: purchaser,
    });
  const box = (
    name: string,
    purchaseId: PurchaseId | null = null,
    carrierId?: VendorId,
  ) =>
    insertFieldsFixture(ctx.db, "shipment", {
      name,
      purchaseId,
      ...(carrierId ? { carrierId } : {}),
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
    sourceRunId: RunId = runId,
  ) =>
    logAuditEntries(
      ctx.db,
      { ...ctx.actor, runId: sourceRunId },
      ids.map((entityId) => ({
        entityKind,
        entityId,
        action: "create" as const,
      })),
    );
  const queueMilestone = (
    shipmentId: string,
    kind: "out_for_delivery" | "delayed" | "delivered",
    members: readonly MemberPhone[] = [buyer, other],
  ) =>
    getDb(ctx.db)
      .insert(deviceAlertDelivery)
      .values(
        members.map((member) => ({
          deviceId: member.installId,
          auditId: randomUUID(),
          creationKey: `${SHIPMENT_MILESTONE_KEY_PREFIX}${shipmentId}:${kind}`,
          registration: member.generation,
          batchId: randomUUID(),
        })),
      );

  const credentials = await syntheticApnsCredentials();
  /** Makes every pending row due, dispatches once, and returns what each phone was sent. */
  const dispatch = async (status = 200, third?: MemberPhone) => {
    await getDb(ctx.db)
      .update(deviceAlertDelivery)
      .set({ availableAt: new Date(0) });
    const sent: SentPush[] = [];
    let unexpectedDestination = false;
    const recipients = new Map<string, SentPush["to"]>([
      [buyer.pushToken, "buyer"],
      [other.pushToken, "other"],
    ]);
    if (third) recipients.set(third.pushToken, "third");
    const transport: ApnsTransport = async (request) => {
      const to = recipients.get(request.pushToken);
      if (!to) {
        unexpectedDestination = true;
        return { status: 400, reason: "Unexpected test destination" };
      }
      sent.push({
        to,
        collapseId: request.headers["apns-collapse-id"]!,
        body: request.body,
      });
      return { status, reason: status === 200 ? null : "ServiceUnavailable" };
    };
    await dispatchBackgroundAlerts(ctx.db, { transport, credentials });
    expect(unexpectedDestination).toBe(false);
    return {
      buyer: sent.filter((push) => push.to === "buyer"),
      other: sent.filter((push) => push.to === "other"),
      third: sent.filter((push) => push.to === "third"),
    };
  };
  const unsettled = async () =>
    (
      await getDb(ctx.db)
        .select({ acceptedAt: deviceAlertDelivery.acceptedAt })
        .from(deviceAlertDelivery)
    ).filter((row) => row.acceptedAt === null).length;
  return {
    buyer,
    other,
    runOf,
    order,
    box,
    assign,
    admit,
    queueMilestone,
    dispatch,
    unsettled,
  };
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
  expect(alertTitle(retried.other)).toBe("Cubby added 2 results");
  expect(await unsettled()).toBe(0);
});

it("tells the other member only that the buyer's package was delivered", async () => {
  const { buyer, order, box, queueMilestone, dispatch, unsettled } =
    await household();
  const carrier = await insertFieldsFixture(ctx.db, "vendor", {
    name: "Synthetic carrier",
  });
  const bought = await order("Synthetic buyer order", buyer.party.id);
  const item = await insertFieldsFixture(ctx.db, "product", { name: ITEM });
  for (const name of [ITEM, "Synthetic item in another parcel"]) {
    await createPurchaseEventRecord(ctx.db, "expense", {
      purchaseId: bought.id,
      name,
      date: "2026-12-01",
      cost: moneyToMinor(42),
      costType: "materials",
      trade: "other",
      economicRole: "vendor",
      lineBasis: "item_line",
      lineKind: "principal",
    });
  }
  const parcel = await box("Synthetic box", bought.id, carrier.id);
  await getDb(ctx.db).insert(shipmentItem).values({
    shipmentId: parcel.id,
    productId: item.id,
    quantity: 1,
  });
  const observation = (await addShopEvidence(parcel.id, buyer, true))!;
  await getDb(ctx.db)
    .insert(shipmentObservation)
    .values({
      shipmentId: observation.shipmentId,
      sourceCaptureId: observation.sourceCaptureId,
      sourceKey: observation.sourceKey,
      sourcePackageId: observation.sourcePackageId,
      occurrenceKey: "synthetic-eta",
      fingerprint: "synthetic-eta",
      event: {
        ...observation.event,
        kind: "delivered",
        time: { kind: "instant", value: "2026-12-02T02:00:00Z" },
        timeBasis: "estimate",
      },
      firstSeenAt: STAMP,
      lastSeenAt: STAMP,
    });

  for (const [kind, requiredSnippets] of [
    ["out_for_delivery", [ITEM]],
    ["delayed", [ITEM, "Now expected 2026-12-01"]],
  ] as const) {
    await queueMilestone(parcel.id, kind);
    const sent = await dispatch();
    expect(sent.buyer).toHaveLength(1);
    for (const snippet of requiredSnippets) {
      expect(sent.buyer[0]!.body).toContain(snippet);
    }
    expect(sent.buyer[0]!.body).not.toContain("+ 1 more");
    expect(sent.other).toEqual([]);
    expect(await unsettled()).toBe(0);
  }

  await queueMilestone(parcel.id, "delivered");
  const sent = await dispatch();
  expect(JSON.parse(sent.buyer[0]!.body)).toMatchObject({
    entity: "shipment",
    entityId: parcel.shortcode,
  });
  for (const detail of [SHOP, ITEM])
    expect(sent.buyer[0]!.body).toContain(detail);
  expectGenericDelivered(sent.other, "Robin", [
    SHOP,
    ITEM,
    carrier.name,
    parcel.shortcode,
    bought.shortcode,
    parcel.id,
  ]);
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

it("routes Shop backfill and Gmail results to the originating member without changing general Mine", async () => {
  const { buyer, other, runOf, order, box, admit, dispatch, unsettled } =
    await household();
  const backfillRun = await runOf("shop_sync", "manual", {
    input: {
      kind: "shop_sync",
      mode: "backfill",
      from: "2026-01-01",
      to: "2026-12-01",
    },
  });
  const scanned = await box("Synthetic backfill scanned box");
  const noScan = await box("Synthetic backfill no-scan box");
  await addShopEvidence(scanned.id, buyer, true);
  await addShopEvidence(noScan.id, buyer);

  await admit("shipment", [scanned.id, noScan.id], backfillRun);
  expect(await unsettled()).toBe(4);
  const mine = await loadRecordParties(ctx.db, [
    { entityKind: "shipment", entityId: scanned.id },
    { entityKind: "shipment", entityId: noScan.id },
  ]);
  expect(mine.get(entityRefKey("shipment", scanned.id))).toBeNull();
  expect(mine.get(entityRefKey("shipment", noScan.id))).toBeNull();

  const sent = await dispatch();
  expectDigest(sent.buyer, "Cubby added 2 results", [
    "Synthetic backfill scanned box",
    "Synthetic backfill no-scan box",
  ]);
  expect(sent.other).toEqual([]);
  expect(await unsettled()).toBe(0);

  // Mixed batch: Gmail lineage fallback + shared maintenance task + other's known purchase.
  const discoveryRun = await runOf("mail_discovery", "scheduled");
  const mailImportRun = await runOf("mail_import", "discovery", {
    parentRunId: discoveryRun,
  });
  const gmailOrder = await order("Synthetic gmail order", null);
  const otherOrder = await order("Synthetic other order", other.party.id);
  const sharedTask = await insertFieldsFixture(ctx.db, "task", {
    name: "Synthetic shared task",
    trade: "other",
    assigneeId: null,
  });
  await admit("purchase", [gmailOrder.id], mailImportRun);
  await admit("purchase", [otherOrder.id]);
  await admit("task", [sharedTask.id]);

  const mixed = await dispatch();
  expectDigest(
    mixed.buyer,
    "Cubby added 2 results",
    ["Synthetic gmail order", "Synthetic shared task"],
    ["Synthetic other order"],
  );
  expectDigest(
    mixed.other,
    "Cubby added 2 results",
    ["Synthetic other order", "Synthetic shared task"],
    ["Synthetic gmail order"],
  );
});

it("respects known purchaser over Shop/Gmail evidence and routes no-scan vs unknown maintenance records", async () => {
  const {
    buyer,
    other,
    runOf,
    order,
    box,
    admit,
    queueMilestone,
    dispatch,
    unsettled,
  } = await household();
  const shopSyncRun = await runOf("shop_sync", "scheduled");
  const othersOrder = await order("Synthetic other purchaser", other.party.id);
  const linkedBox = await box("Synthetic known-buyer box", othersOrder.id);
  await addShopEvidence(linkedBox.id, buyer, true);
  await admit("purchase", [othersOrder.id], shopSyncRun);
  await admit("shipment", [linkedBox.id], shopSyncRun);

  const known = await dispatch();
  expect(known.buyer).toEqual([]);
  expectDigest(known.other, "Cubby added 2 results", [
    "Synthetic other purchaser",
    "Synthetic known-buyer box",
  ]);

  await queueMilestone(linkedBox.id, "delivered");
  const knownDelivered = await dispatch();
  expect(alertEntityId(knownDelivered.other)).toBe(linkedBox.shortcode);
  expectGenericDelivered(knownDelivered.buyer, "Sam", [
    "Synthetic known-buyer box",
    linkedBox.shortcode,
  ]);

  // Under buyer's maintenance run: no-scan source package (other), no-scan tracking link (buyer),
  // and unknown shipment/purchase (shared — maintenance actor never implies ownership).
  const pkgBox = await box("Synthetic no-scan package box");
  await addShopEvidence(pkgBox.id, other);
  const linkBox = await box("Synthetic no-scan link box");
  const buyerEmail = await addEmailCapture(buyer);
  await getDb(ctx.db)
    .insert(shipmentTrackingLink)
    .values({
      emailId: buyerEmail.message.id,
      shipmentId: linkBox.id,
      url: `https://tracking.example.test/${randomUUID()}`,
      portalKind: "shopify_order_status",
      expiresAt: new Date(Date.now() + 86_400_000),
    });
  const unknownBox = await box("Synthetic unknown maintenance box");
  const unknownOrder = await order("Synthetic unknown maintenance order", null);

  await admit("shipment", [pkgBox.id, linkBox.id, unknownBox.id]);
  await admit("purchase", [unknownOrder.id]);
  const maint = await dispatch();
  expectDigest(
    maint.buyer,
    "Cubby added 3 results",
    ["Synthetic no-scan link box", "Synthetic unknown maintenance box"],
    ["Synthetic no-scan package box"],
  );
  expectDigest(
    maint.other,
    "Cubby added 3 results",
    ["Synthetic no-scan package box", "Synthetic unknown maintenance box"],
    ["Synthetic no-scan link box"],
  );
  expect(await unsettled()).toBe(0);
});

it("admits the later carrier scan when the earlier one was refreshed last", async () => {
  const { buyer } = await household();
  const parcel = await insertFieldsFixture(ctx.db, "shipment", {
    name: "Synthetic timed scans",
    purpose: "incoming",
  });
  const evidence = await addShopEvidence(parcel.id, buyer, true);
  const db = getDb(ctx.db);
  const now = new Date("2026-12-01T23:00:00Z");
  const source = {
    shipmentId: evidence!.shipmentId,
    sourceCaptureId: evidence!.sourceCaptureId,
    sourceKey: evidence!.sourceKey,
    sourcePackageId: evidence!.sourcePackageId,
    firstSeenAt: new Date("2026-12-01T21:30:00Z"),
  };
  const [delivered] = await db
    .insert(shipmentObservation)
    .values([
      {
        ...source,
        occurrenceKey: "synthetic-delivered",
        fingerprint: "synthetic-delivered",
        lastSeenAt: new Date("2026-12-01T22:00:00Z"),
        event: {
          ...evidence!.event,
          kind: "delivered",
          time: { kind: "instant", value: "2026-12-01T21:00:00Z" },
        },
      },
      {
        ...source,
        occurrenceKey: "synthetic-out-for-delivery",
        fingerprint: "synthetic-out-for-delivery",
        lastSeenAt: now,
        event: {
          ...evidence!.event,
          kind: "out_for_delivery",
          time: { kind: "instant", value: "2026-12-01T16:00:00Z" },
        },
      },
    ])
    .returning({ id: shipmentObservation.id });

  expect(await admitShipmentMilestoneAlerts(ctx.db, [parcel.id], now)).toBe(
    true,
  );
  const queued = await db
    .select({
      observation: deviceAlertDelivery.auditId,
      key: deviceAlertDelivery.creationKey,
    })
    .from(deviceAlertDelivery);
  expect(queued.length).toBeGreaterThan(0);
  expect(
    queued.every(
      ({ observation, key }) =>
        observation === delivered?.id &&
        key === `${SHIPMENT_MILESTONE_KEY_PREFIX}${parcel.id}:delivered`,
    ),
  ).toBe(true);
});

it("handles shared evidence, unlinked milestones, run-fallback milestones, and unknown milestone regressions", async () => {
  const {
    buyer,
    other,
    runOf,
    box,
    admit,
    queueMilestone,
    dispatch,
    unsettled,
  } = await household();
  const third = await memberWithPhone("Alex Synthetic", "synthetic-third", "c");
  const carrier = await insertFieldsFixture(ctx.db, "vendor", {
    name: "Synthetic stealth carrier",
  });

  // Shared Shop + Gmail evidence routes to both evidenced members and hides details from third.
  const sharedBox = await box("Synthetic shared box", null, carrier.id);
  const obs = await addShopEvidence(sharedBox.id, buyer, true);
  const otherMail = await addEmailCapture(other);
  await getDb(ctx.db)
    .insert(shipmentObservationCapture)
    .values({
      observationId: obs!.id,
      captureId: otherMail.capture.id,
      firstSeenAt: new Date("2026-12-01T13:00:00Z"),
      lastSeenAt: new Date("2026-12-01T13:00:00Z"),
    });
  await admit("shipment", [sharedBox.id]);
  const sharedRes = await dispatch(200, third);
  expect([
    sharedRes.buyer.length,
    sharedRes.other.length,
    sharedRes.third.length,
  ]).toEqual([1, 1, 0]);

  await queueMilestone(sharedBox.id, "out_for_delivery", [buyer, other, third]);
  const sharedOfd = await dispatch(200, third);
  expect([
    sharedOfd.buyer.length,
    sharedOfd.other.length,
    sharedOfd.third.length,
  ]).toEqual([1, 1, 0]);

  await queueMilestone(sharedBox.id, "delivered", [buyer, other, third]);
  const sharedDel = await dispatch(200, third);
  expect([sharedDel.buyer.length, sharedDel.other.length]).toEqual([1, 1]);
  expectGenericDelivered(sharedDel.third, "Robin and Sam", [
    "Synthetic shared box",
    carrier.name,
    sharedBox.shortcode,
    sharedBox.id,
  ]);

  // Unlinked single-owner shipment (no scans) hides out_for_delivery/delayed and strips delivered details.
  const stealthBox = await box("Synthetic stealth parcel", null, carrier.id);
  await addShopEvidence(stealthBox.id, buyer);
  for (const kind of ["out_for_delivery", "delayed"] as const) {
    await queueMilestone(stealthBox.id, kind);
    const sent = await dispatch(200, third);
    expect([sent.buyer.length, sent.other.length]).toEqual([1, 0]);
  }
  await queueMilestone(stealthBox.id, "delivered");
  const stealthDel = await dispatch(200, third);
  expect(alertEntityId(stealthDel.buyer)).toBe(stealthBox.shortcode);
  expectGenericDelivered(stealthDel.other, "Robin", [
    "Synthetic stealth parcel",
    carrier.name,
    stealthBox.shortcode,
    stealthBox.id,
  ]);

  // Run-member fallback for milestones on an unlinked shop_sync shipment with no evidence rows.
  const runOnlyBox = await box("Synthetic run-fallback parcel");
  await admit("shipment", [runOnlyBox.id], await runOf("shop_sync", "manual"));
  await dispatch(200, third);
  await queueMilestone(runOnlyBox.id, "out_for_delivery");
  expect((await dispatch(200, third)).other).toEqual([]);
  await queueMilestone(runOnlyBox.id, "delivered");
  expectGenericDelivered((await dispatch(200, third)).other, "Robin", [
    "Synthetic run-fallback parcel",
    runOnlyBox.shortcode,
  ]);

  // Truly unknown maintenance shipment still alerts both members.
  const unknownBox = await box("Synthetic unknown shared parcel");
  await admit("shipment", [unknownBox.id]);
  await dispatch(200, third);
  await queueMilestone(unknownBox.id, "delivered");
  const unknownDel = await dispatch(200, third);
  expect([
    alertEntityId(unknownDel.buyer),
    alertEntityId(unknownDel.other),
  ]).toEqual([unknownBox.shortcode, unknownBox.shortcode]);
  expect(await unsettled()).toBe(0);
});

it("deduplicates a Run notice and skips quiet-hour admission", async () => {
  const { buyer } = await household();
  const asked = { runId: randomUUID(), memberPartyId: buyer.party.id };
  const admitAt = (hour: number) => {
    const at = householdDateTime("2026-12-02", hour * 60);
    vi.useFakeTimers({
      now: at.getTime() - admissionClockOffset(),
      toFake: ["Date"],
    });
    return admitRunNotice(ctx.db, RUN_QUESTIONS_KEY_PREFIX, asked, at);
  };
  try {
    expect(await admitAt(2)).toBe(false);
    expect(await admitAt(23)).toBe(false);
    expect(await admitAt(10)).toBe(true);
    expect(await admitAt(11)).toBe(false);
  } finally {
    vi.useRealTimers();
  }
});

it("derives push subtitle after recipient filtering, across grouped Runs and predecessor lineage", async () => {
  const { buyer, other, runOf, order, admit, dispatch, unsettled } =
    await household();

  const shopRun = await runOf("shop_sync", "scheduled", {
    input: {
      kind: "shop_sync",
      mode: "incremental",
      from: "2026-12-01",
      to: "2026-12-02",
    },
  });
  const recheckRun = await runOf("mail_import", "discovery", {
    input: {
      kind: "mail_research",
      sources: [{ orderMailId: randomUUID(), checksum: "a".repeat(64) }],
      selection: "recheck",
    },
  });

  // Recipient filtering: buyer sees only Shop, other sees only mail re-check.
  const buyerOrder = await order("Synthetic buyer Shop order", buyer.party.id);
  const otherOrder = await order("Synthetic other mail order", other.party.id);
  await admit("purchase", [buyerOrder.id], shopRun);
  await admit("purchase", [otherOrder.id], recheckRun);

  const filtered = await dispatch();
  expect(alertSubtitle(filtered.buyer)).toBe(
    "From a check for new Shop orders",
  );
  expect(alertSubtitle(filtered.other)).toBe("From a re-check of saved mail");
  expect(await unsettled()).toBe(0);

  // Grouped Purchase: Purchase from shop_sync + Expense on that Purchase from mail re-check
  // collapse into one result row, keeping BOTH contributing Runs.
  const groupedOrder = await order(
    "Synthetic grouped purchase",
    buyer.party.id,
  );
  const groupedLine = await createPurchaseEventRecord(ctx.db, "expense", {
    purchaseId: groupedOrder.id,
    name: ITEM,
    date: "2026-12-01",
    cost: moneyToMinor(18),
    costType: "materials",
    trade: "other",
    economicRole: "vendor",
    lineBasis: "item_line",
    lineKind: "principal",
  });
  await admit("purchase", [groupedOrder.id], shopRun);
  await admit("expense", [groupedLine.id], recheckRun);

  const grouped = await dispatch();
  expect(alertTitle(grouped.buyer)).toBe("Added Purchase");
  expect(alertSubtitle(grouped.buyer)).toBe("From several sources");
  expect(grouped.other).toEqual([]);
  expect(await unsettled()).toBe(0);

  // Predecessor retry lineage: retry without selection inherits predecessor's recheck selection.
  const retryRun = await runOf("mail_import", "discovery", {
    input: {
      kind: "mail_research",
      sources: [{ orderMailId: randomUUID(), checksum: "b".repeat(64) }],
    },
  });
  await getDb(ctx.db)
    .update(runTable)
    .set({ predecessorRunId: recheckRun })
    .where(eq(runTable.id, retryRun));
  const retriedOrder = await order("Synthetic retried order", buyer.party.id);
  await admit("purchase", [retriedOrder.id], retryRun);

  const retried = await dispatch();
  expect(alertSubtitle(retried.buyer)).toBe("From a re-check of saved mail");
  expect(await unsettled()).toBe(0);
});

it("settles stale rotated registration rows without starving newer alerts", async () => {
  const { buyer, order, admit, dispatch, unsettled } = await household();

  // Admit an alert under registration gen1.
  const staleOrder = await order("Synthetic stale gen1 order", buyer.party.id);
  await admit("purchase", [staleOrder.id]);
  expect(await unsettled()).toBe(2);

  // Rotate buyer's push registration from gen1 -> gen2 before dispatch runs.
  const [installRow] = await getDb(ctx.db)
    .select({ pushRegistration: deviceInstall.pushRegistration })
    .from(deviceInstall)
    .where(eq(deviceInstall.id, buyer.installId));
  const rotatedGeneration = randomUUID();
  await getDb(ctx.db)
    .update(deviceInstall)
    .set({
      pushRegistration: {
        ...(installRow!.pushRegistration as Record<string, unknown>),
        generation: rotatedGeneration,
      },
    })
    .where(eq(deviceInstall.id, buyer.installId));

  // Admit a newer alert under registration gen2.
  const freshOrder = await order("Synthetic fresh gen2 order", buyer.party.id);
  await admit("purchase", [freshOrder.id]);

  // Dispatch settles the stale gen1 batch without sending it and delivers the fresh gen2 alert.
  const result = await dispatch();
  expect(result.buyer).toHaveLength(1);
  expect(alertEntityId(result.buyer)).toBe(freshOrder.shortcode);
  expect(result.buyer[0]!.body).toContain("Synthetic fresh gen2 order");
  expect(result.buyer[0]!.body).not.toContain("Synthetic stale gen1 order");
  expect(await unsettled()).toBe(0);
});

it("dead-letters a poison-pill alert at MAX_ALERT_ATTEMPTS so later alerts proceed", async () => {
  const { buyer, order, admit } = await household();
  const credentials = await syntheticApnsCredentials();

  // Admit Alert #1 and backdate it by 10 minutes so Alert #2 lands in a separate batch.
  const firstOrder = await order("Synthetic poison alert", buyer.party.id);
  await admit("purchase", [firstOrder.id]);
  const [firstRow] = await getDb(ctx.db)
    .select({ id: deviceAlertDelivery.id })
    .from(deviceAlertDelivery)
    .where(eq(deviceAlertDelivery.deviceId, buyer.installId));
  if (!firstRow) throw new Error("Expected Alert #1 row");
  const earlier = new Date(Date.now() - 10 * 60_000);
  await getDb(ctx.db)
    .update(deviceAlertDelivery)
    .set({
      createdAt: earlier,
      availableAt: earlier,
      attempts: MAX_ALERT_ATTEMPTS - 1,
    })
    .where(eq(deviceAlertDelivery.id, firstRow.id));

  // Admit Alert #2 on the same device (outside the 2-minute coalescing window) and make it due now.
  const secondOrder = await order("Synthetic healthy alert", buyer.party.id);
  await admit("purchase", [secondOrder.id]);
  await getDb(ctx.db)
    .update(deviceAlertDelivery)
    .set({ availableAt: new Date(0) });

  // Remove the other member's rows so dispatch exercises buyer's queue directly.
  const sentBodies: string[] = [];
  const transport: ApnsTransport = async (req) => {
    if (req.body.includes("Synthetic poison alert")) {
      return { status: 500, reason: "InternalServerError" };
    }
    sentBodies.push(req.body);
    return { status: 200, reason: null };
  };

  // One dispatch pass: Alert #1 hits attempt MAX_ALERT_ATTEMPTS and is dead-lettered,
  // unblocking Alert #2 on the next iteration of the same pass.
  const nextWake = await dispatchBackgroundAlerts(ctx.db, {
    transport,
    credentials,
  });

  const [poisonAfter] = await getDb(ctx.db)
    .select({
      attempts: deviceAlertDelivery.attempts,
      acceptedAt: deviceAlertDelivery.acceptedAt,
      deadAt: deviceAlertDelivery.deadAt,
      claimToken: deviceAlertDelivery.claimToken,
      lastError: deviceAlertDelivery.lastError,
    })
    .from(deviceAlertDelivery)
    .where(eq(deviceAlertDelivery.id, firstRow.id));
  expect(poisonAfter).toMatchObject({
    attempts: MAX_ALERT_ATTEMPTS,
    acceptedAt: null,
    claimToken: null,
    lastError: "APNs 500: InternalServerError",
  });
  expect(poisonAfter?.deadAt).toBeInstanceOf(Date);
  expect(
    sentBodies.some((body) => body.includes("Synthetic healthy alert")),
  ).toBe(true);
  // Dead-lettered rows must not schedule infinite wakeups.
  expect(nextWake).toBeNull();
});

it("recovers from a crash on the final attempt by dead-lettering expired exhausted rows and unblocking later alerts", async () => {
  const { buyer, order, admit } = await household();
  const credentials = await syntheticApnsCredentials();

  const crashedOrder = await order("Synthetic crashed alert", buyer.party.id);
  await admit("purchase", [crashedOrder.id]);
  const [crashedRow] = await getDb(ctx.db)
    .select({ id: deviceAlertDelivery.id })
    .from(deviceAlertDelivery)
    .where(eq(deviceAlertDelivery.deviceId, buyer.installId));
  if (!crashedRow) throw new Error("Expected crashed row");

  const expired = new Date(Date.now() - 10 * 60_000);
  await getDb(ctx.db)
    .update(deviceAlertDelivery)
    .set({
      createdAt: expired,
      availableAt: expired,
      attempts: MAX_ALERT_ATTEMPTS,
      claimToken: randomUUID(),
      acceptedAt: null,
      deadAt: null,
    })
    .where(eq(deviceAlertDelivery.id, crashedRow.id));

  const nextOrder = await order("Synthetic unblocked alert", buyer.party.id);
  await admit("purchase", [nextOrder.id]);
  await getDb(ctx.db)
    .update(deviceAlertDelivery)
    .set({ availableAt: new Date(0) });

  const sentBodies: string[] = [];
  const transport: ApnsTransport = async (req) => {
    sentBodies.push(req.body);
    return { status: 200, reason: null };
  };

  const nextWake = await dispatchBackgroundAlerts(ctx.db, {
    transport,
    credentials,
  });

  const [crashedAfter] = await getDb(ctx.db)
    .select({
      attempts: deviceAlertDelivery.attempts,
      deadAt: deviceAlertDelivery.deadAt,
      claimToken: deviceAlertDelivery.claimToken,
    })
    .from(deviceAlertDelivery)
    .where(eq(deviceAlertDelivery.id, crashedRow.id));
  expect(crashedAfter?.attempts).toBe(MAX_ALERT_ATTEMPTS);
  expect(crashedAfter?.claimToken).toBeNull();
  expect(crashedAfter?.deadAt).toBeInstanceOf(Date);
  expect(
    sentBodies.some((body) => body.includes("Synthetic unblocked alert")),
  ).toBe(true);
  expect(
    sentBodies.some((body) => body.includes("Synthetic crashed alert")),
  ).toBe(false);
  expect(nextWake).toBeNull();
});
