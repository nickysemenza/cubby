import { randomUUID } from "node:crypto";

import type { ActorContext } from "@cubby/schemas/context";
import { parseShortcodeFor, userId } from "@cubby/schemas/identifiers";
import { eq } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { expect, it } from "vite-plus/test";

import {
  clearDeliveryLiveActivity,
  registerDeliveryLiveActivity,
} from "~/domains/device/server/repo/device-push";
import { householdDateTime } from "~/lib/household-date";
import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import { session, user } from "~/server/db/auth.schema";
import { getDb } from "~/server/db/helpers/core";
import {
  deliveryLiveActivityRegistration,
  shipmentObservation,
  shipmentSourceCapture,
  shipmentSourcePackage,
  vendor,
} from "~/server/db/schema";
import type { ApnsTransport } from "~/server/generic/push/repo/apns";
import { syntheticApnsCredentials } from "~/server/generic/push/repo/delivery.fixtures";

import { syncDeliveryLiveActivities } from "./delivery-live-activity";
import { readArrivals } from "./pulse-evidence";

const ctx = withTestDb();

type SentLiveActivityPush = {
  token: string;
  pushType: string | undefined;
  topic: string | undefined;
  body: Record<string, unknown>;
};

const DAY = "2026-12-30";
const MIDDAY = householdDateTime(DAY, 12 * 60 + 25); // 12:25 PM PT
const QUIET_NIGHT = householdDateTime(DAY, 23 * 60 + 30); // 11:30 PM PT

async function createMemberInstall(name: string) {
  const uid = userId.parse(randomUUID());
  await getDb(ctx.db)
    .insert(user)
    .values({
      id: uid,
      name,
      email: `${name.toLowerCase()}-${uid.slice(0, 6)}@synthetic.test`,
      emailVerified: true,
    });
  const party = await insertFieldsFixture(ctx.db, "ledgerParty", {
    name,
    kind: "member",
    userId: uid,
  });
  const sessionId = randomUUID();
  await getDb(ctx.db)
    .insert(session)
    .values({
      id: sessionId,
      token: randomUUID(),
      userId: uid,
      expiresAt: new Date(Date.now() + 86_400_000),
      updatedAt: new Date(),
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
  const actor: ActorContext = {
    userId: uid,
    deviceId: phone.id,
    deviceInstallId: install.id,
    oauthClientId: null,
    runId: null,
    channel: "api",
  };
  return { userId: uid, party, sessionId, phone, install, actor };
}

async function addShopShipment(params: {
  owner: Awaited<ReturnType<typeof createMemberInstall>>;
  vendorName: string;
  trackingNumber: string;
  carrierName: string;
  status: "out_for_delivery" | "delivered";
  eventTime: Date;
}) {
  const seller = await insertFieldsFixture(ctx.db, "vendor", {
    name: params.vendorName,
  });
  const [existingCarrier] = await getDb(ctx.db)
    .select()
    .from(vendor)
    .where(eq(vendor.name, params.carrierName))
    .limit(1);
  const carrier =
    existingCarrier ??
    (await insertFieldsFixture(ctx.db, "vendor", {
      name: params.carrierName,
    }));
  const shipment = await insertFieldsFixture(ctx.db, "shipment", {
    name: `${params.vendorName} package`,
    carrierId: carrier.id,
    resolvedSellerVendorId: seller.id,
  });
  const shopOrder = await insertFieldsFixture(ctx.db, "shopOrder", {
    ledgerPartyId: params.owner.party.id,
    shopOrderId: `syn-order-${randomUUID().slice(0, 8)}`,
    source: "shopify",
    displayName: `${params.vendorName} order`,
    rawPayload: {},
  });
  const sourceKey = `shop_order:${shopOrder.shortcode}`;
  const [capture] = await getDb(ctx.db)
    .insert(shipmentSourceCapture)
    .values({
      sourceKey,
      checksum: randomUUID().replaceAll("-", "").repeat(2),
      source: {
        kind: "shop_order",
        shopOrderId: parseShortcodeFor("shopOrder", shopOrder.shortcode),
        capturedAt: params.eventTime.toISOString(),
        trackingNumber: params.trackingNumber,
        carrierName: params.carrierName,
        content: "{}",
      },
      shopOrderId: shopOrder.id,
      actorUserId: params.owner.userId,
    })
    .returning();
  const [pkg] = await getDb(ctx.db)
    .insert(shipmentSourcePackage)
    .values({
      shipmentId: shipment.id,
      sourceKey,
      packageKey: `pkg-${randomUUID().slice(0, 8)}`,
    })
    .returning();
  await getDb(ctx.db)
    .insert(shipmentObservation)
    .values({
      shipmentId: shipment.id,
      sourceCaptureId: capture!.id,
      sourceKey,
      sourcePackageId: pkg!.id,
      occurrenceKey: `occ-${randomUUID()}`,
      fingerprint: randomUUID(),
      event: {
        sourceEventKey: null,
        kind: params.status,
        time: { kind: "instant", value: params.eventTime.toISOString() },
        timeBasis: "stated_event",
        rawStatus:
          params.status === "delivered" ? "Delivered" : "Out for delivery",
        location: "Portland, OR",
        carrierName: params.carrierName,
        carrierId: null,
        trackingNumber: params.trackingNumber,
      },
      firstSeenAt: params.eventTime,
      lastSeenAt: params.eventTime,
    });
  return { shipment, capture: capture!, pkg: pkg!, carrier };
}

function captureTransport(
  responder?: (
    pushToken: string,
    body: Record<string, unknown>,
  ) => { status: number; reason: string | null },
) {
  const sent: SentLiveActivityPush[] = [];
  const transport: ApnsTransport = async (request) => {
    const body = JSON.parse(request.body) as Record<string, unknown>;
    sent.push({
      token: request.pushToken,
      pushType: request.headers["apns-push-type"],
      topic: request.headers["apns-topic"],
      body,
    });
    return (
      responder?.(request.pushToken, body) ?? { status: 200, reason: null }
    );
  };
  return { sent, transport };
}

it("starts via push-to-start with input-push-token, reconciles updates with dedupe, anonymizes household deliveries, ends on delivered, and respects dismissal", async () => {
  const alex = await createMemberInstall("Alex Rivera");
  const sam = await createMemberInstall("Sam Patel");
  const credentials = await syntheticApnsCredentials();

  const startToken = "a".repeat(64);
  const updateToken = "b".repeat(64);

  await registerDeliveryLiveActivity(ctx.db, alex.actor, alex.sessionId, {
    pushToStartToken: startToken,
    environment: "development",
    appIdentity: "production",
  });

  // 1. Out-for-delivery shipment for Alex + unlinked out-for-delivery shipment for Sam (must NOT leak to Alex).
  const alexShip = await addShopShipment({
    owner: alex,
    vendorName: "Synthetic Lantern Co",
    trackingNumber: "SYNTRACKALEX1",
    carrierName: "UPS",
    status: "out_for_delivery",
    eventTime: householdDateTime(DAY, 9 * 60),
  });
  await addShopShipment({
    owner: sam,
    vendorName: "Secret Boutique",
    trackingNumber: "SYNTRACKSAM01",
    carrierName: "FedEx",
    status: "out_for_delivery",
    eventTime: householdDateTime(DAY, 9 * 60 + 15),
  });

  const { sent, transport } = captureTransport();

  // First sync starts the Activity with input-push-token: 1 and claims a session.
  const first = await syncDeliveryLiveActivities(ctx.db, {
    transport,
    credentials,
    now: MIDDAY,
  });
  expect(first.sent).toBe(1);
  expect(first.nextWakeAt).toBeNull();
  expect(sent).toHaveLength(1);
  expect(sent[0]!.token).toBe(startToken);
  expect(sent[0]!.pushType).toBe("liveactivity");
  expect(sent[0]!.topic).toBe("com.nickysemenza.cubby.push-type.liveactivity");
  const startAps = sent[0]!.body.aps as Record<string, unknown>;
  expect(startAps.event).toBe("start");
  expect(startAps["input-push-token"]).toBe(1);
  expect(startAps["attributes-type"]).toBe("DeliveryActivityAttributes");
  const claimedSession = (startAps.attributes as { sessionID: string })
    .sessionID;
  expect(claimedSession).toBeTruthy();
  const startSerialized = JSON.stringify(sent[0]!.body);
  expect(startSerialized).toContain("Synthetic Lantern Co");
  expect(startSerialized).toContain(
    `cubby://entity/${alexShip.shipment.shortcode}`,
  );
  expect(startSerialized).not.toContain("Secret Boutique");
  expect(startSerialized).not.toContain("Sam");

  // Second sync 5 minutes later (past 90s grace) with unchanged state must NOT re-alert.
  const duplicateGuard = await syncDeliveryLiveActivities(ctx.db, {
    transport,
    credentials,
    now: new Date(MIDDAY.getTime() + 5 * 60_000),
  });
  expect(duplicateGuard.sent).toBe(0);
  expect(sent).toHaveLength(1);

  // Stale dismissal for an unrelated session must NOT cancel the pending starting session.
  await registerDeliveryLiveActivity(ctx.db, alex.actor, alex.sessionId, {
    dismissedSessionId: "stale-prior-session-id",
    environment: "development",
    appIdentity: "production",
  });
  const [stillStarting] = await getDb(ctx.db)
    .select()
    .from(deliveryLiveActivityRegistration)
    .where(eq(deliveryLiveActivityRegistration.deviceId, alex.install.id));
  expect(stillStarting?.activityState).toBe("starting");
  expect(stillStarting?.activitySessionId).toBe(claimedSession);

  // 2. Sam's package is delivered today + Alex's phone reports its update push token.
  await addShopShipment({
    owner: sam,
    vendorName: "Secret Watchmaker",
    trackingNumber: "SYNTRACKSAM02",
    carrierName: "UPS",
    status: "delivered",
    eventTime: householdDateTime(DAY, 12 * 60 + 12),
  });
  await registerDeliveryLiveActivity(ctx.db, alex.actor, alex.sessionId, {
    activityToken: updateToken,
    activitySessionId: claimedSession,
    environment: "development",
    appIdentity: "production",
  });

  // Sync reconciles immediately via updateToken and includes anonymized row for Sam.
  const updated = await syncDeliveryLiveActivities(ctx.db, {
    transport,
    credentials,
    now: new Date(MIDDAY.getTime() + 60_000),
  });
  expect(updated.sent).toBe(1);
  expect(sent).toHaveLength(2);
  expect(sent[1]!.token).toBe(updateToken);
  const updateAps = sent[1]!.body.aps as Record<string, unknown>;
  expect(updateAps.event).toBe("update");
  const updateSerialized = JSON.stringify(updateAps["content-state"]);
  expect(updateSerialized).toContain("Package for Sam");
  expect(updateSerialized).toContain("cubby://today");
  expect(updateSerialized).not.toContain("Secret Watchmaker");
  expect(updateSerialized).not.toContain("SYNTRACKSAM02");

  // 3. Re-sync 2 minutes later with no semantic change: 0 pushes (updatedAtEpoch excluded from dedupe).
  const deduped = await syncDeliveryLiveActivities(ctx.db, {
    transport,
    credentials,
    now: new Date(MIDDAY.getTime() + 180_000),
  });
  expect(deduped.sent).toBe(0);
  expect(sent).toHaveLength(2);

  // 4. Alex's shipment is delivered -> ends the Live Activity with 15-minute dismissal.
  const deliveredAt = householdDateTime(DAY, 12 * 60 + 30);
  await getDb(ctx.db)
    .insert(shipmentObservation)
    .values({
      shipmentId: alexShip.shipment.id,
      sourceCaptureId: alexShip.capture.id,
      sourceKey: alexShip.capture.sourceKey,
      sourcePackageId: alexShip.pkg.id,
      occurrenceKey: `occ-${randomUUID()}`,
      fingerprint: randomUUID(),
      event: {
        sourceEventKey: null,
        kind: "delivered",
        time: { kind: "instant", value: deliveredAt.toISOString() },
        timeBasis: "stated_event",
        rawStatus: "Delivered at front door",
        location: "Portland, OR",
        carrierName: "UPS",
        carrierId: null,
        trackingNumber: "SYNTRACKALEX1",
      },
      firstSeenAt: deliveredAt,
      lastSeenAt: deliveredAt,
    });

  const ended = await syncDeliveryLiveActivities(ctx.db, {
    transport,
    credentials,
    now: new Date(deliveredAt.getTime() + 30_000),
  });
  expect(ended.sent).toBe(1);
  expect(sent).toHaveLength(3);
  const endAps = sent[2]!.body.aps as Record<string, unknown>;
  expect(endAps.event).toBe("end");
  expect(endAps["dismissal-date"]).toBe((endAps.timestamp as number) + 15 * 60);
  expect(
    (endAps["content-state"] as { allDelivered: boolean }).allDelivered,
  ).toBe(true);

  const [afterEnd] = await getDb(ctx.db)
    .select()
    .from(deliveryLiveActivityRegistration)
    .where(eq(deliveryLiveActivityRegistration.deviceId, alex.install.id));
  expect(afterEnd?.activityToken).toBeNull();
  expect(afterEnd?.pushToStartToken).toBe(startToken);
  expect(afterEnd?.activityState).toBe("idle");

  // 5. Delivered-only state must NOT re-start a fresh Activity.
  const noResurrect = await syncDeliveryLiveActivities(ctx.db, {
    transport,
    credentials,
    now: new Date(deliveredAt.getTime() + 60_000),
  });
  expect(noResurrect.sent).toBe(0);
  expect(sent).toHaveLength(3);

  // 6. A new out-for-delivery shipment starts again, then user dismissal suppresses restart until state changes.
  await addShopShipment({
    owner: alex,
    vendorName: "Synthetic Tea House",
    trackingNumber: "SYNTRACKALEX2",
    carrierName: "USPS",
    status: "out_for_delivery",
    eventTime: householdDateTime(DAY, 13 * 60),
  });
  const secondStart = await syncDeliveryLiveActivities(ctx.db, {
    transport,
    credentials,
    now: householdDateTime(DAY, 13 * 60 + 5),
  });
  expect(secondStart.sent).toBe(1);
  const secondSession = (
    (sent[3]!.body.aps as Record<string, unknown>).attributes as {
      sessionID: string;
    }
  ).sessionID;

  await registerDeliveryLiveActivity(ctx.db, alex.actor, alex.sessionId, {
    dismissedSessionId: secondSession,
    environment: "development",
    appIdentity: "production",
  });
  const afterDismiss = await syncDeliveryLiveActivities(ctx.db, {
    transport,
    credentials,
    now: householdDateTime(DAY, 13 * 60 + 10),
  });
  expect(afterDismiss.sent).toBe(0);
});

it("defers during quiet hours and isolates dead update tokens from push-to-start tokens", async () => {
  const alex = await createMemberInstall("Alex Quiet");
  const credentials = await syntheticApnsCredentials();
  const startToken = "c".repeat(64);
  const deadUpdateToken = "d".repeat(64);

  await registerDeliveryLiveActivity(ctx.db, alex.actor, alex.sessionId, {
    pushToStartToken: startToken,
    activityToken: deadUpdateToken,
    activitySessionId: randomUUID(),
    environment: "development",
    appIdentity: "production",
  });
  await addShopShipment({
    owner: alex,
    vendorName: "Synthetic Bakery",
    trackingNumber: "SYNTRACKQUIET1",
    carrierName: "UPS",
    status: "out_for_delivery",
    eventTime: householdDateTime(DAY, 10 * 60),
  });

  // Quiet hours: sends nothing and returns a wake time at morning.
  const quiet = captureTransport();
  const quietResult = await syncDeliveryLiveActivities(ctx.db, {
    transport: quiet.transport,
    credentials,
    now: QUIET_NIGHT,
  });
  expect(quietResult.sent).toBe(0);
  expect(quietResult.nextWakeAt).not.toBeNull();
  expect(quiet.sent).toHaveLength(0);

  // Dead update token: clears ONLY activityToken while retaining pushToStartToken.
  const dead = captureTransport(() => ({
    status: 410,
    reason: "Unregistered",
  }));
  const deadResult = await syncDeliveryLiveActivities(ctx.db, {
    transport: dead.transport,
    credentials,
    now: MIDDAY,
  });
  expect(deadResult.sent).toBe(0);
  const [row] = await getDb(ctx.db)
    .select()
    .from(deliveryLiveActivityRegistration)
    .where(eq(deliveryLiveActivityRegistration.deviceId, alex.install.id));
  expect(row?.activityToken).toBeNull();
  expect(row?.pushToStartToken).toBe(startToken);
});

it("prefers same-day date-only delivered over timed out_for_delivery without borrowing prior delivered clocks and honors local IANA zones", async () => {
  const alex = await createMemberInstall("Alex Precision");
  const ship = await addShopShipment({
    owner: alex,
    vendorName: "Synthetic Florist",
    trackingNumber: "SYNTRACKDATE1",
    carrierName: "USPS",
    status: "out_for_delivery",
    eventTime: householdDateTime(DAY, 8 * 60),
  });
  // Yesterday's erroneous delivered clock + today's date-only delivered scan.
  await getDb(ctx.db)
    .insert(shipmentObservation)
    .values([
      {
        shipmentId: ship.shipment.id,
        sourceCaptureId: ship.capture.id,
        sourceKey: ship.capture.sourceKey,
        sourcePackageId: ship.pkg.id,
        occurrenceKey: `occ-${randomUUID()}`,
        fingerprint: randomUUID(),
        event: {
          sourceEventKey: null,
          kind: "delivered",
          time: {
            kind: "instant",
            value: householdDateTime("2026-12-29", 14 * 60).toISOString(),
          },
          timeBasis: "stated_event",
          rawStatus: "Delivered yesterday",
          location: null,
          carrierName: "USPS",
          carrierId: null,
          trackingNumber: "SYNTRACKDATE1",
        },
        firstSeenAt: MIDDAY,
        lastSeenAt: MIDDAY,
      },
      {
        shipmentId: ship.shipment.id,
        sourceCaptureId: ship.capture.id,
        sourceKey: ship.capture.sourceKey,
        sourcePackageId: ship.pkg.id,
        occurrenceKey: `occ-${randomUUID()}`,
        fingerprint: randomUUID(),
        event: {
          sourceEventKey: null,
          kind: "delivered",
          time: { kind: "date", value: DAY },
          timeBasis: "stated_event",
          rawStatus: "Delivered today",
          location: null,
          carrierName: "USPS",
          carrierId: null,
          trackingNumber: "SYNTRACKDATE1",
        },
        firstSeenAt: MIDDAY,
        lastSeenAt: MIDDAY,
      },
    ]);

  // Second shipment delivered at 1:00 AM Eastern on Dec 31 -> 10:00 PM Pacific on Dec 30.
  const eastShip = await addShopShipment({
    owner: alex,
    vendorName: "Synthetic Press",
    trackingNumber: "SYNTRACKEAST1",
    carrierName: "UPS",
    status: "out_for_delivery",
    eventTime: householdDateTime(DAY, 7 * 60),
  });
  await getDb(ctx.db)
    .insert(shipmentObservation)
    .values({
      shipmentId: eastShip.shipment.id,
      sourceCaptureId: eastShip.capture.id,
      sourceKey: eastShip.capture.sourceKey,
      sourcePackageId: eastShip.pkg.id,
      occurrenceKey: `occ-${randomUUID()}`,
      fingerprint: randomUUID(),
      event: {
        sourceEventKey: null,
        kind: "delivered",
        time: {
          kind: "local",
          value: "2026-12-31T01:00:00",
          timezone: "America/New_York",
        },
        timeBasis: "stated_event",
        rawStatus: "Delivered",
        location: null,
        carrierName: "UPS",
        carrierId: null,
        trackingNumber: "SYNTRACKEAST1",
      },
      firstSeenAt: MIDDAY,
      lastSeenAt: MIDDAY,
    });

  const arrivals = await readArrivals(
    ctx.db,
    {
      id: alex.party.id,
      shortcode: parseShortcodeFor("ledgerParty", alex.party.shortcode),
    },
    MIDDAY,
  );
  const dateOnly = arrivals.arriving.find(
    (row) => row.shipmentShortcode === ship.shipment.shortcode,
  );
  expect(dateOnly?.status).toBe("delivered");
  expect(dateOnly?.statusDay).toBe(DAY);
  expect(dateOnly?.deliveredAt).toBeNull();

  const eastern = arrivals.arriving.find(
    (row) => row.shipmentShortcode === eastShip.shipment.shortcode,
  );
  expect(eastern?.status).toBe("delivered");
  // 01:00 EST on Dec 31 == 22:00 PST on Dec 30 == 2026-12-31T06:00:00.000Z
  expect(eastern?.statusDay).toBe(DAY);
  expect(eastern?.deliveredAt).toBe("2026-12-31T06:00:00.000Z");
});

it("handles immediate dismissal of a locally started Activity and replacement Activity tokens cleanly", async () => {
  const alex = await createMemberInstall("Alex Lifecycle");
  const credentials = await syntheticApnsCredentials();
  const startToken = "e".repeat(64);
  const localTokenA = "1".repeat(64);
  const localTokenB = "2".repeat(64);
  const sessionA = randomUUID();
  const sessionB = randomUUID();

  await addShopShipment({
    owner: alex,
    vendorName: "Synthetic Roasters",
    trackingNumber: "SYNTRACKLIFE1",
    carrierName: "UPS",
    status: "out_for_delivery",
    eventTime: householdDateTime(DAY, 9 * 60),
  });

  // Register push-to-start + locally started Activity A, then immediately dismiss A before any server sync.
  await registerDeliveryLiveActivity(ctx.db, alex.actor, alex.sessionId, {
    pushToStartToken: startToken,
    activityToken: localTokenA,
    activitySessionId: sessionA,
    environment: "development",
    appIdentity: "production",
  });
  await registerDeliveryLiveActivity(
    ctx.db,
    alex.actor,
    alex.sessionId,
    {
      dismissedSessionId: sessionA,
      environment: "development",
      appIdentity: "production",
    },
    { now: MIDDAY },
  );

  const { sent, transport } = captureTransport();
  // Dismissal captured the current semantic key, so the first sync does not restart.
  const firstSync = await syncDeliveryLiveActivities(ctx.db, {
    transport,
    credentials,
    now: MIDDAY,
  });
  expect(firstSync.sent).toBe(0);
  expect(sent).toHaveLength(0);

  // Subsequent sync with unchanged state also stays suppressed.
  const secondSync = await syncDeliveryLiveActivities(ctx.db, {
    transport,
    credentials,
    now: new Date(MIDDAY.getTime() + 60_000),
  });
  expect(secondSync.sent).toBe(0);
  expect(sent).toHaveLength(0);

  // A new local Activity B cleanly replaces the old state and receives updates.
  await registerDeliveryLiveActivity(ctx.db, alex.actor, alex.sessionId, {
    activityToken: localTokenB,
    activitySessionId: sessionB,
    environment: "development",
    appIdentity: "production",
  });
  const thirdSync = await syncDeliveryLiveActivities(ctx.db, {
    transport,
    credentials,
    now: new Date(MIDDAY.getTime() + 120_000),
  });
  expect(thirdSync.sent).toBe(1);
  expect(sent[0]?.token).toBe(localTokenB);
});

it("suppresses restart when a locally started Activity is dismissed before its initial token registered", async () => {
  const alex = await createMemberInstall("Alex UnregisteredDismiss");
  const credentials = await syntheticApnsCredentials();
  const startToken = "f".repeat(64);
  const unregisteredLocalSession = randomUUID();

  await addShopShipment({
    owner: alex,
    vendorName: "Synthetic Ceramics",
    trackingNumber: "SYNTRACKUNREG1",
    carrierName: "UPS",
    status: "out_for_delivery",
    eventTime: householdDateTime(DAY, 9 * 60),
  });

  // Device registered pushToStartToken while idle; user started a local Activity and dismissed it
  // before its initial activityToken ever reached the server.
  await registerDeliveryLiveActivity(ctx.db, alex.actor, alex.sessionId, {
    pushToStartToken: startToken,
    environment: "development",
    appIdentity: "production",
  });
  await registerDeliveryLiveActivity(
    ctx.db,
    alex.actor,
    alex.sessionId,
    {
      dismissedSessionId: unregisteredLocalSession,
      environment: "development",
      appIdentity: "production",
    },
    { now: MIDDAY },
  );

  const { sent, transport } = captureTransport();
  const res = await syncDeliveryLiveActivities(ctx.db, {
    transport,
    credentials,
    now: MIDDAY,
  });
  expect(res.sent).toBe(0);
  expect(sent).toHaveLength(0);

  // A new delivery arrives, then the device retries the same dismissal and its token lands
  // late. Neither may widen the dismissal or revive the dismissed Activity.
  await addShopShipment({
    owner: alex,
    vendorName: "Synthetic Candles",
    trackingNumber: "SYNTRACKUNREG2",
    carrierName: "USPS",
    status: "out_for_delivery",
    eventTime: householdDateTime(DAY, 12 * 60 + 30),
  });
  const later = householdDateTime(DAY, 12 * 60 + 35);
  await registerDeliveryLiveActivity(
    ctx.db,
    alex.actor,
    alex.sessionId,
    {
      dismissedSessionId: unregisteredLocalSession,
      environment: "development",
      appIdentity: "production",
    },
    { now: later },
  );
  await registerDeliveryLiveActivity(ctx.db, alex.actor, alex.sessionId, {
    activityToken: "7".repeat(64),
    activitySessionId: unregisteredLocalSession,
    environment: "development",
    appIdentity: "production",
  });
  const restarted = await syncDeliveryLiveActivities(ctx.db, {
    transport,
    credentials,
    now: later,
  });
  expect(restarted.sent).toBe(1);
  expect(sent[0]?.token).toBe(startToken);
});

it("does not swallow a new overnight delivery into a dismissal recorded during quiet hours", async () => {
  const alex = await createMemberInstall("Alex QuietDismiss");
  const credentials = await syntheticApnsCredentials();
  const startToken = "9".repeat(64);
  const localToken = "8".repeat(64);
  const localSession = randomUUID();
  const nextMorning = householdDateTime("2026-12-31", 7 * 60 + 5);

  await addShopShipment({
    owner: alex,
    vendorName: "Synthetic Books",
    trackingNumber: "SYNTRACKNIGHT1",
    carrierName: "UPS",
    status: "out_for_delivery",
    eventTime: householdDateTime(DAY, 18 * 60),
  });

  await registerDeliveryLiveActivity(ctx.db, alex.actor, alex.sessionId, {
    pushToStartToken: startToken,
    activityToken: localToken,
    activitySessionId: localSession,
    environment: "development",
    appIdentity: "production",
  });
  // User dismisses at 11:30 PM during quiet hours before any server push recorded lastStateKey.
  await registerDeliveryLiveActivity(
    ctx.db,
    alex.actor,
    alex.sessionId,
    {
      dismissedSessionId: localSession,
      environment: "development",
      appIdentity: "production",
    },
    { now: QUIET_NIGHT },
  );

  const { sent, transport } = captureTransport();
  // Quiet-hours sync defers without sending.
  const nightSync = await syncDeliveryLiveActivities(ctx.db, {
    transport,
    credentials,
    now: QUIET_NIGHT,
  });
  expect(nightSync.sent).toBe(0);

  // A brand-new shipment goes out for delivery the next morning.
  await addShopShipment({
    owner: alex,
    vendorName: "Synthetic Coffee",
    trackingNumber: "SYNTRACKMORN2",
    carrierName: "USPS",
    status: "out_for_delivery",
    eventTime: householdDateTime("2026-12-31", 6 * 60 + 30),
  });

  // At 7:05 AM the new delivery MUST start a fresh Live Activity instead of being swallowed.
  const morningSync = await syncDeliveryLiveActivities(ctx.db, {
    transport,
    credentials,
    now: nextMorning,
  });
  expect(morningSync.sent).toBe(1);
  expect(sent).toHaveLength(1);
});

const TARGET = {
  environment: "development",
  appIdentity: "production",
} as const;

async function heldRegistration(
  install: Awaited<ReturnType<typeof createMemberInstall>>["install"],
) {
  const [row] = await getDb(ctx.db)
    .select()
    .from(deliveryLiveActivityRegistration)
    .where(eq(deliveryLiveActivityRegistration.deviceId, install.id));
  return row!;
}

function outForDelivery(
  owner: Awaited<ReturnType<typeof createMemberInstall>>,
  label: string,
  minutes: number,
) {
  return addShopShipment({
    owner,
    vendorName: `Synthetic ${label}`,
    trackingNumber: `SYNTRACK${label.toUpperCase()}`,
    carrierName: "UPS",
    status: "out_for_delivery",
    eventTime: householdDateTime(DAY, minutes),
  });
}

it("ignores a delayed token from a dismissed or cleared Activity", async () => {
  const alex = await createMemberInstall("Alex LateToken");
  const register = (
    input: Omit<
      Parameters<typeof registerDeliveryLiveActivity>[3],
      keyof typeof TARGET
    >,
  ) =>
    registerDeliveryLiveActivity(ctx.db, alex.actor, alex.sessionId, {
      ...input,
      ...TARGET,
    });
  const [a, b, c] = [randomUUID(), randomUUID(), randomUUID()];
  const tokenB = "b2".repeat(32);

  await register({ activityToken: "a1".repeat(32), activitySessionId: a });
  await register({ dismissedSessionId: a });
  await register({ activityToken: tokenB, activitySessionId: b });
  // A clear for a session the server never held still retires it.
  await register({ activityToken: null, activitySessionId: c });

  await register({ activityToken: "a3".repeat(32), activitySessionId: a });
  await register({ activityToken: "c1".repeat(32), activitySessionId: c });
  const held = await heldRegistration(alex.install);
  expect(held.activitySessionId).toBe(b);
  expect(held.activityToken).toBe(tokenB);

  await register({ activityToken: null, activitySessionId: b });
  await register({ activityToken: "b4".repeat(32), activitySessionId: b });
  expect((await heldRegistration(alex.install)).activityState).toBe("idle");

  // Sign-out clear removes the install registration row entirely.
  await clearDeliveryLiveActivity(ctx.db, alex.actor);
  const rowsAfterSignOut = await getDb(ctx.db)
    .select()
    .from(deliveryLiveActivityRegistration)
    .where(eq(deliveryLiveActivityRegistration.deviceId, alex.install.id));
  expect(rowsAfterSignOut).toHaveLength(0);
});

it("does not let a stale dismissal widen a newer one to a delivery that arrived since", async () => {
  const alex = await createMemberInstall("Alex StaleDismiss");
  const credentials = await syntheticApnsCredentials();
  const [a, b] = [randomUUID(), randomUUID()];
  const dismiss = (sessionId: string, now: Date) =>
    registerDeliveryLiveActivity(
      ctx.db,
      alex.actor,
      alex.sessionId,
      { dismissedSessionId: sessionId, ...TARGET },
      { now },
    );
  await outForDelivery(alex, "Lamps", 9 * 60);
  await registerDeliveryLiveActivity(ctx.db, alex.actor, alex.sessionId, {
    pushToStartToken: "a5".repeat(32),
    ...TARGET,
  });
  await dismiss(a, MIDDAY);
  await registerDeliveryLiveActivity(ctx.db, alex.actor, alex.sessionId, {
    activityToken: "b5".repeat(32),
    activitySessionId: b,
    ...TARGET,
  });
  await dismiss(b, MIDDAY);
  const captured = (await heldRegistration(alex.install)).dismissedStateKey;
  expect(captured).not.toBeNull();

  await outForDelivery(alex, "Kettles", 12 * 60 + 30);
  const later = householdDateTime(DAY, 12 * 60 + 35);
  await dismiss(a, later);
  await dismiss(randomUUID(), later);
  expect((await heldRegistration(alex.install)).dismissedStateKey).toBe(
    captured,
  );

  const { transport } = captureTransport();
  const sync = await syncDeliveryLiveActivities(ctx.db, {
    transport,
    credentials,
    now: later,
  });
  expect(sync.sent).toBe(1);
});

it("accepts an unregistered survivor's dismissal once its retired duplicate is cleared", async () => {
  const alex = await createMemberInstall("Alex Survivor");
  const credentials = await syntheticApnsCredentials();
  const survivor = randomUUID();
  const { sent, transport } = captureTransport();
  await outForDelivery(alex, "Vases", 9 * 60);
  await registerDeliveryLiveActivity(ctx.db, alex.actor, alex.sessionId, {
    pushToStartToken: "a6".repeat(32),
    ...TARGET,
  });
  await syncDeliveryLiveActivities(ctx.db, {
    transport,
    credentials,
    now: MIDDAY,
  });
  const duplicate = (await heldRegistration(alex.install)).activitySessionId!;

  await registerDeliveryLiveActivity(ctx.db, alex.actor, alex.sessionId, {
    activityToken: null,
    activitySessionId: duplicate,
    ...TARGET,
  });
  await registerDeliveryLiveActivity(
    ctx.db,
    alex.actor,
    alex.sessionId,
    { dismissedSessionId: survivor, ...TARGET },
    { now: MIDDAY },
  );
  await syncDeliveryLiveActivities(ctx.db, {
    transport,
    credentials,
    now: new Date(MIDDAY.getTime() + 5 * 60_000),
  });
  expect(sent).toHaveLength(1);
  expect((await heldRegistration(alex.install)).activityState).toBe(
    "dismissed",
  );
});

it.each([
  { result: "accepted", status: 200, reason: null },
  { result: "dead-token", status: 410, reason: "Unregistered" },
  { result: "transient", status: 503, reason: "ServiceUnavailable" },
])(
  "keeps a newer Activity intact when an older push returns $result",
  async ({ status, reason }) => {
    const alex = await createMemberInstall("Alex InFlight");
    const credentials = await syntheticApnsCredentials();
    const older = randomUUID();
    await outForDelivery(alex, "Clocks", 9 * 60);
    await registerDeliveryLiveActivity(ctx.db, alex.actor, alex.sessionId, {
      pushToStartToken: "a7".repeat(32),
      activityToken: "b7".repeat(32),
      activitySessionId: older,
      ...TARGET,
    });

    const newer = captureTransport();
    let claimed: Awaited<ReturnType<typeof heldRegistration>> | undefined;
    await syncDeliveryLiveActivities(ctx.db, {
      credentials,
      now: MIDDAY,
      // While the older update is in flight, its Activity ends and a new one starts.
      transport: async () => {
        await registerDeliveryLiveActivity(ctx.db, alex.actor, alex.sessionId, {
          activityToken: null,
          activitySessionId: older,
          ...TARGET,
        });
        await outForDelivery(alex, "Frames", 12 * 60);
        await syncDeliveryLiveActivities(ctx.db, {
          transport: newer.transport,
          credentials,
          now: MIDDAY,
        });
        claimed = await heldRegistration(alex.install);
        return { status, reason };
      },
    });

    expect(newer.sent).toHaveLength(1);
    expect(claimed?.activityState).toBe("starting");
    expect(claimed?.activitySessionId).not.toBe(older);
    expect(await heldRegistration(alex.install)).toEqual(claimed);
  },
);

it("retires a session cleared before any registration row exists", async () => {
  const alex = await createMemberInstall("Alex EarlyClear");
  const [a, b] = [randomUUID(), randomUUID()];
  const register = (activitySessionId: string, activityToken: string | null) =>
    registerDeliveryLiveActivity(ctx.db, alex.actor, alex.sessionId, {
      activityToken,
      activitySessionId,
      ...TARGET,
    });

  await register(a, null);
  const created = await heldRegistration(alex.install);
  expect(created.activityState).toBe("idle");
  expect(created.retiredSessionIds).toEqual([a]);

  await register(b, "b8".repeat(32));
  await register(a, "a8".repeat(32));
  expect((await heldRegistration(alex.install)).activitySessionId).toBe(b);

  // Clearing another session leaves the live one; clearing its own returns to idle.
  await register(randomUUID(), null);
  expect((await heldRegistration(alex.install)).activityState).toBe("active");
  await register(b, null);
  expect((await heldRegistration(alex.install)).activityState).toBe("idle");
});

it("retires a dismissed session even while another is live so a delayed token cannot revive it", async () => {
  const alex = await createMemberInstall("Alex IgnoredDismiss");
  const [a, b] = [randomUUID(), randomUUID()];
  const register = (
    input: Pick<
      Parameters<typeof registerDeliveryLiveActivity>[3],
      "activityToken" | "activitySessionId" | "dismissedSessionId"
    >,
  ) =>
    registerDeliveryLiveActivity(ctx.db, alex.actor, alex.sessionId, {
      ...input,
      ...TARGET,
    });

  await register({ activityToken: "a9".repeat(32), activitySessionId: a });
  await register({ dismissedSessionId: b });
  const held = await heldRegistration(alex.install);
  expect(held.activitySessionId).toBe(a);
  expect(held.retiredSessionIds).toEqual([b]);

  // A delayed token for dismissed session B must never overwrite live session A.
  await register({ activityToken: "b9".repeat(32), activitySessionId: b });
  const stillA = await heldRegistration(alex.install);
  expect(stillA.activitySessionId).toBe(a);
  expect(stillA.activityToken).toBe("a9".repeat(32));
});

it.each([
  { from: "dismissed", status: 200 },
  { from: "active, ended", status: 200 },
  { from: "active, dead token", status: 410 },
])("rotates generation when $from becomes idle", async ({ from, status }) => {
  const alex = await createMemberInstall("Alex Rotation");
  const session = randomUUID();
  await registerDeliveryLiveActivity(
    ctx.db,
    alex.actor,
    alex.sessionId,
    from === "dismissed"
      ? { dismissedSessionId: session, ...TARGET }
      : {
          activityToken: "c9".repeat(32),
          activitySessionId: session,
          ...TARGET,
        },
    { now: MIDDAY },
  );
  const before = await heldRegistration(alex.install);
  expect(before.activityState).not.toBe("idle");

  // Nothing is out for delivery, so this pass returns the install to idle.
  const { transport } = captureTransport(() => ({
    status,
    reason: status === 200 ? null : "Unregistered",
  }));
  await syncDeliveryLiveActivities(ctx.db, {
    transport,
    credentials: await syntheticApnsCredentials(),
    now: MIDDAY,
  });
  const after = await heldRegistration(alex.install);
  expect(after.activityState).toBe("idle");
  expect(after.generation).not.toBe(before.generation);
});
