import type { ShipmentEvidence } from "@cubby/schemas/shipment-evidence";
import { and, eq, isNull, like, sql } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { publishEmailLinkDecision } from "~/domains/email/server/repo/email-link-write";
import {
  memberImportWorld,
  retainedMailFixture,
} from "~/domains/purchase-import/server/operations/order-import.fixtures";
import {
  editShipmentObservation,
  mergeShipment,
  recordShipmentEvidence,
} from "~/domains/shipment/server/repo/evidence";
import { recordRepeatedParcelDeliveries } from "~/domains/shipment/server/repo/parcel-repeats";
import { reconcileShipment } from "~/domains/shipment/server/repo/reconcile-shipment";
import { syncShipmentTrackingKeys } from "~/domains/shipment/server/repo/shipment-identity-writer";
import { updateShipmentWhere } from "~/domains/shipment/server/repo/shipment-mutations";
import {
  claimTrackingRegistration,
  settleTrackingRegistration,
} from "~/domains/shipment/server/repo/tracking-registrations";
import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import { withDatabaseOperationMetrics } from "~/server/db/db-observability";
import { getDb, withTransactionDatabase } from "~/server/db/helpers/core";
import {
  auditLog,
  orderMailEvent,
  parcelSyncReceipt,
  purchase,
  shipment,
  shipmentObservation,
  shipmentObservationCapture,
  shipmentPackageObservation,
  shipmentSourceCapture,
  shipmentSourcePackage,
  shipmentTrackingRegistration,
  shopOrder,
} from "~/server/db/schema";
import { decision } from "~/server/db/tables/field-provenance";
import type { ExternalAccountJsonObject } from "~/server/generic/external-account/rpc";

import {
  runParcelSync,
  type ParcelSyncAccount,
  type ParcelSyncPorts,
} from "./parcel-sync";

const DAY_MS = 86_400_000;
const START = new Date(Date.now() - 6 * 3_600_000);
const day = (back: number) =>
  new Date(START.getTime() - back * DAY_MS).toISOString().slice(0, 10);

type Delivery = {
  carrier_code: string;
  tracking_number: string;
  status_code: number;
  description?: string;
  extra_information?: string;
  date_expected?: string;
  events: {
    event: string;
    date: string;
    location?: string;
    additional?: string;
  }[];
};

const scans = (count: number): Delivery["events"] =>
  Array.from({ length: count }, (_, index) => ({
    event:
      index === count - 1
        ? "Shipper created a label"
        : `Arrived at Facility ${count - index}`,
    date: `${day(2 + Math.floor(index / 3))} ${20 - (index % 3) * 4}:15`,
    location: `Example City ${index}, CA`,
  }));
const carrier = (code: string, number: string, count = 4): Delivery => ({
  carrier_code: code,
  tracking_number: number,
  status_code: 2,
  date_expected: day(-3),
  events: scans(count),
});
const amazon = (order: string, box: string, count = 4): Delivery => ({
  carrier_code: "amzlus",
  tracking_number: order,
  extra_information: box,
  description: `Synthetic item ${box}`,
  status_code: 2,
  events: scans(count),
});
const withScan = (
  delivery: Delivery,
  scan: Partial<Delivery["events"][number]> = {},
): Delivery => ({
  ...delivery,
  events: [
    { event: "Departed Facility", date: `${day(1)} 08:15`, ...scan },
    ...delivery.events,
  ],
});

const UPS = "1Z999AA10123456784";
const USPS = "9400100000000000000001";
const ORDER = "111-0000000-0000001";

/** One connected account whose deliveries and clock a test moves. */
function parcelWorld(initial: Delivery[]) {
  const world = {
    deliveries: initial,
    now: START,
    meta: {} as ExternalAccountJsonObject,
    alarms: { burst: 0, clear: 0 },
    /** Tracking references the last poll recorded as repeats. */
    repeated: [] as string[],
    ports: {} as ParcelSyncPorts,
  };
  const state = () => ({
    provider: "parcel" as const,
    connected: true,
    hasCredentials: true,
    accountLabel: null,
    meta: world.meta,
    updatedAt: null,
  });
  const account: ParcelSyncAccount = {
    getAccountState: async () => state(),
    patchAccountMeta: async ({ patch }) => {
      world.meta = { ...world.meta, ...patch };
      return state();
    },
    reserveQuota: async () => ({
      ok: true,
      quotas: [],
      credentials: { apiKey: "synthetic-parcel-key-0123456789abcdef" },
    }),
    reportGateOutcome: async () => ({
      provider: "parcel",
      connected: true,
      status: "open",
      retryAt: null,
      streak: 0,
      upstream429Count: 0,
      localDeferralCount: 0,
      lastUpstream429At: null,
      lastErrorDetail: null,
      updatedAt: null,
    }),
    getQuotaStatus: async () => [],
    scheduleBurstAlarm: async () => {
      world.alarms.burst++;
    },
    clearBurstAlarm: async () => {
      world.alarms.clear++;
    },
  };
  world.ports = {
    account: () => account,
    householdDefault: { get: async () => null },
    telemetry: async () => {},
    now: () => world.now,
    fetch: async () =>
      Response.json({ success: true, deliveries: world.deliveries }),
    recordRepeats: async (db, scope, deliveries, writeFull) => {
      const result = await recordRepeatedParcelDeliveries(
        db,
        scope,
        deliveries,
        writeFull,
      );
      world.repeated = [...result].map(
        (delivery) =>
          delivery.amazon?.shipmentId ?? delivery.providerTrackingNumber,
      );
      return result;
    },
  };
  return world;
}
type World = ReturnType<typeof parcelWorld>;

/** The sync as it writes every delivery in full, for comparison. */
const fullWrites: ParcelSyncPorts["recordRepeats"] = async (
  _db,
  _scope,
  deliveries,
  writeFull,
) => {
  for (const delivery of deliveries) await writeFull(delivery);
  return new Set();
};

describe("Repeated Parcel polls", () => {
  const ctx = withTestDb();

  const seedVendors = async () => {
    const world = await memberImportWorld(ctx.db, ctx.actor);
    for (const name of ["UPS", "USPS", "FedEx", "Amazon Logistics"])
      await insertWithShortcode(ctx.db, "vendor", { name });
    return world;
  };
  const poll = async (world: World, mode: "burst" | "hourly" = "burst") => {
    world.now = new Date(world.now.getTime() + 15 * 60_000);
    const [summary] = await runParcelSync(ctx.db, mode, {}, world.ports);
    return summary!;
  };
  /** Everything a poll may write, except the header observations a repeat need not add. */
  const stored = async () => {
    const db = getDb(ctx.db);
    return {
      shipments: await db.select().from(shipment).orderBy(shipment.id),
      observations: await db
        .select()
        .from(shipmentObservation)
        .orderBy(shipmentObservation.id),
      observationCaptures: await db
        .select()
        .from(shipmentObservationCapture)
        .orderBy(shipmentObservationCapture.id),
      captures: await db
        .select()
        .from(shipmentSourceCapture)
        .orderBy(shipmentSourceCapture.id),
      packages: await db
        .select()
        .from(shipmentSourcePackage)
        .orderBy(shipmentSourcePackage.id),
      registrations: await db
        .select()
        .from(shipmentTrackingRegistration)
        .orderBy(shipmentTrackingRegistration.id),
      audits: await db.select().from(auditLog).orderBy(auditLog.id),
    };
  };
  /** Writing every delivery in full at the same instant finds nothing left to change. */
  const expectNothingLeft = async (world: World) => {
    const before = await stored();
    const [summary] = await runParcelSync(
      ctx.db,
      "burst",
      {},
      { ...world.ports, recordRepeats: fullWrites },
    );
    expect(summary).toMatchObject({
      updatedShipments: 0,
      standaloneShipments: 0,
      error: null,
    });
    expect(await stored()).toEqual(before);
  };
  const byNumber = async (number: string) => {
    const [row] = await getDb(ctx.db)
      .select()
      .from(shipment)
      .where(eq(shipment.trackingNumber, number));
    return row!;
  };
  const registration = async (shipmentId: string) => {
    const [row] = await getDb(ctx.db)
      .select()
      .from(shipmentTrackingRegistration)
      .where(eq(shipmentTrackingRegistration.shipmentId, shipmentId as never));
    return row;
  };

  it("records an unchanged poll in a fixed number of statements, leaving what full writes leave", async () => {
    await seedVendors();
    const world = parcelWorld([
      ...Array.from({ length: 5 }, (_, index) =>
        carrier("ups", `1Z999AA1012345678${index}`, 8),
      ),
      ...Array.from({ length: 4 }, (_, index) =>
        carrier("usps", `940010000000000000000${index}`, 8),
      ),
      ...Array.from({ length: 5 }, (_, index) =>
        amazon(`111-0000000-000000${index}`, `SyntheticShip${index}`, 6),
      ),
    ]);
    const measured = (ports: ParcelSyncPorts, mode: "burst" | "hourly") =>
      withDatabaseOperationMetrics(async (metrics) => {
        world.now = new Date(world.now.getTime() + 15 * 60_000);
        const [summary] = await runParcelSync(ctx.db, mode, {}, ports);
        return { summary, queries: metrics.queryCount };
      });
    await poll(world);
    const full = await measured(
      { ...world.ports, recordRepeats: fullWrites },
      "burst",
    );
    const headers = () => getDb(ctx.db).$count(shipmentPackageObservation);
    const kept = await headers();
    for (const mode of ["burst", "hourly"] as const) {
      const repeat = await measured(world.ports, mode);
      expect(repeat.summary).toMatchObject({
        ...full.summary,
        mode,
        deliveriesSeen: 14,
        updatedShipments: 0,
        standaloneShipments: 0,
        error: null,
      });
      expect(world.repeated).toHaveLength(14);
      expect(repeat.queries).toBeLessThan(100);
      expect(repeat.queries * 10).toBeLessThan(full.queries);
    }
    expect(await headers()).toBe(kept);
    await expectNothingLeft(world);
    const seen = await getDb(ctx.db).select().from(shipmentObservation);
    expect(new Set(seen.map((row) => row.lastSeenAt.getTime()))).toEqual(
      new Set([world.now.getTime()]),
    );
    const synced = await getDb(ctx.db)
      .select()
      .from(shipmentTrackingRegistration);
    expect(synced).toHaveLength(14);
    for (const row of synced) expect(row.lastSyncedAt).toEqual(world.now);
  });

  it("writes only the deliveries whose scans changed, arrived late or were corrected", async () => {
    await seedVendors();
    const others = [carrier("usps", USPS), amazon(ORDER, "SyntheticShipA1")];
    const original = carrier("ups", UPS);
    const world = parcelWorld([original, ...others]);
    await poll(world);
    const late = {
      ...original,
      events: [
        ...original.events,
        { event: "Origin scan", date: `${day(5)} 07:15` },
      ],
    };
    const first = (patch: Partial<Delivery["events"][number]>) => ({
      ...original,
      status_code: 7,
      events: [
        { ...original.events[0]!, ...patch },
        ...original.events.slice(1),
      ],
    });
    // Parcel's scan key holds the location, so only the detail revises a scan in place.
    const moved = first({ location: "Corrected City, CA" });
    const corrected = first({ additional: "Corrected detail" });
    for (const changed of [withScan(original), late, moved, corrected]) {
      world.deliveries = [changed, ...others];
      expect(await poll(world)).toMatchObject({
        updatedShipments: 1,
        error: null,
      });
      expect(world.repeated.toSorted()).toEqual(
        [USPS, "SyntheticShipA1"].toSorted(),
      );
      await expectNothingLeft(world);
      await poll(world);
      expect(world.repeated).toHaveLength(3);
    }
    // Undoing the correction resends retained content whose first scan is no longer current.
    world.deliveries = [original, ...others];
    await poll(world);
    expect(world.repeated.toSorted()).toEqual(
      [USPS, "SyntheticShipA1"].toSorted(),
    );
    const current = await getDb(ctx.db)
      .select()
      .from(shipmentObservation)
      .where(
        and(
          eq(shipmentObservation.shipmentId, (await byNumber(UPS)).id),
          isNull(shipmentObservation.supersededById),
        ),
      );
    const wordings = current.map(({ event }) => event.rawStatus);
    expect(wordings).toContain(original.events[0]!.event);
    expect(wordings.join()).not.toContain("Corrected detail");
    expect(await registration((await byNumber(UPS)).id)).toMatchObject({
      lastParcelStatusCode: 2,
      lastSyncedAt: world.now,
    });
    await expectNothingLeft(world);
  });

  it("arms and clears the burst alarm from repeated deliveries", async () => {
    await seedVendors();
    const out = {
      ...withScan(carrier("ups", UPS), { event: "Out For Delivery Today" }),
      status_code: 4,
    };
    const world = parcelWorld([out]);
    await poll(world);
    expect(await poll(world)).toMatchObject({ burst: true });
    expect(world.repeated).toEqual([UPS]);
    expect(world.alarms).toEqual({ burst: 2, clear: 0 });
    world.deliveries = [];
    await poll(world);
    expect(world.alarms).toEqual({ burst: 2, clear: 1 });
  });

  it("keeps a member's scan edit, name and carrier through repeats", async () => {
    await seedVendors();
    const world = parcelWorld([carrier("ups", UPS), carrier("usps", USPS)]);
    await poll(world);
    const row = await byNumber(UPS);
    const [scan] = await getDb(ctx.db)
      .select()
      .from(shipmentObservation)
      .where(eq(shipmentObservation.shipmentId, row.id));
    await editShipmentObservation(
      ctx.db,
      {
        shipmentId: row.shortcode,
        observationId: scan!.id,
        patch: { location: "Member City, CA" },
      },
      ctx.actor,
    );
    await updateShipmentWhere(
      ctx.db,
      { name: "Member name" },
      eq(shipment.id, row.id),
      ctx.actor,
    );
    await poll(world);
    expect(world.repeated.toSorted()).toEqual([UPS, USPS].toSorted());
    await expectNothingLeft(world);
    expect((await byNumber(UPS)).name).toBe("Member name");
    // A cleared carrier is the member's; the full write decides what to do with it.
    await updateShipmentWhere(
      ctx.db,
      { carrierId: null },
      eq(shipment.id, row.id),
      ctx.actor,
    );
    await poll(world);
    expect(world.repeated).toEqual([USPS]);
    expect((await byNumber(UPS)).carrierId).toBeNull();
  });

  it("restores missing evidence and links instead of skipping the delivery", async () => {
    await seedVendors();
    const world = parcelWorld([carrier("ups", UPS)]);
    await poll(world);
    const [lost] = await getDb(ctx.db).select().from(shipmentObservation);
    await getDb(ctx.db)
      .delete(shipmentObservationCapture)
      .where(eq(shipmentObservationCapture.observationId, lost!.id));
    await poll(world);
    expect(
      await getDb(ctx.db).$count(
        shipmentObservationCapture,
        eq(shipmentObservationCapture.observationId, lost!.id),
      ),
    ).toBe(1);
    await expectNothingLeft(world);
    await getDb(ctx.db)
      .delete(shipmentObservationCapture)
      .where(eq(shipmentObservationCapture.observationId, lost!.id));
    await getDb(ctx.db)
      .delete(shipmentObservation)
      .where(eq(shipmentObservation.id, lost!.id));
    expect(await poll(world)).toMatchObject({
      updatedShipments: 1,
      error: null,
    });
    expect(world.repeated).toEqual([]);
    await expectNothingLeft(world);
  });

  it("never revives a deleted Shipment or refreshes a merged one's old number", async () => {
    await seedVendors();
    const world = parcelWorld([carrier("ups", UPS), carrier("usps", USPS)]);
    await poll(world);
    const [ups, usps] = [await byNumber(UPS), await byNumber(USPS)];
    await mergeShipment(
      ctx.db,
      { sourceId: ups.shortcode, targetId: usps.shortcode },
      ctx.actor,
    );
    await poll(world);
    // Two deliveries now name one Shipment, so their order decides its sync state.
    expect(world.repeated).toEqual([]);
    expect(await registration(ups.id)).toBeUndefined();
    await expectNothingLeft(world);
    await getDb(ctx.db)
      .update(shipment)
      .set({ deletedAt: new Date() })
      .where(eq(shipment.id, usps.id));
    const before = await registration(usps.id);
    expect(await poll(world)).toMatchObject({ standaloneShipments: 0 });
    expect(world.repeated).toEqual([]);
    expect(await registration(usps.id)).toEqual(before);
    expect(await getDb(ctx.db).$count(shipment)).toBe(2);
  });

  const notice = (
    number: string,
    carrierName: string,
  ): Parameters<typeof recordShipmentEvidence>[1] => {
    const parcel: ShipmentEvidence = {
      shipmentId: null,
      sourceShipmentKey: "synthetic-notice",
      distinctPackageEvidence: null,
      carrierId: null,
      carrierName,
      trackingNumber: number,
      extraTrackingNumbers: [],
      purpose: "incoming",
      observations: [
        {
          sourceEventKey: "notice",
          kind: "in_transit",
          timeBasis: "stated_event",
          time: { kind: "date", value: day(2) },
          rawStatus: "In transit",
          location: null,
          carrierId: null,
          carrierName,
          trackingNumber: number,
        },
      ],
    };
    return {
      source: {
        kind: "tracking_page",
        url: "https://tracking.example/synthetic-notice",
        externalKey: `synthetic-${carrierName}`,
        capturedAt: START.toISOString(),
        content: `Carrier: ${carrierName}\nTracking number: ${number}`,
      },
      purchaseId: null,
      shipments: [parcel],
    };
  };

  it("holds a delivery once another source disputes its carrier, without refreshing its sync", async () => {
    await seedVendors();
    const world = parcelWorld([carrier("ups", UPS), carrier("usps", USPS)]);
    await poll(world);
    // Agreeing evidence leaves the repeat alone.
    await recordShipmentEvidence(ctx.db, notice(UPS, "UPS"), ctx.actor);
    await poll(world);
    expect(world.repeated).toHaveLength(2);
    await expectNothingLeft(world);
    const row = await byNumber(UPS);
    const before = await registration(row.id);
    await recordShipmentEvidence(ctx.db, notice(UPS, "FedEx"), ctx.actor);
    await poll(world);
    expect(world.repeated).toEqual([USPS]);
    expect(await registration(row.id)).toEqual(before);
  });

  it("holds a delivery whose number a second Shipment now carries", async () => {
    await seedVendors();
    const world = parcelWorld([carrier("ups", UPS), carrier("usps", USPS)]);
    await poll(world);
    const row = await byNumber(UPS);
    const before = await registration(row.id);
    const rival = await insertWithShortcode(ctx.db, "shipment", {
      name: "Synthetic rival",
      purpose: "incoming",
    });
    // The Shipment writer would resolve this number onto the first Shipment.
    await getDb(ctx.db)
      .update(shipment)
      .set({ trackingNumber: UPS })
      .where(eq(shipment.id, rival.id));
    await syncShipmentTrackingKeys(getDb(ctx.db), [rival.id]);
    expect(await poll(world)).toMatchObject({ error: null });
    expect(world.repeated).toEqual([USPS]);
    expect(await registration(row.id)).toEqual(before);
  });

  it("repeats an order-level Amazon row until a second Shipment opens on its order", async () => {
    await seedVendors();
    const { extra_information: _box, ...orderLevel } = amazon(ORDER, "none");
    const world = parcelWorld([orderLevel]);
    await poll(world);
    await poll(world);
    expect(world.repeated).toEqual([ORDER]);
    await expectNothingLeft(world);
    const [row] = await getDb(ctx.db).select().from(shipment);
    const before = await registration(row!.id);
    await insertWithShortcode(ctx.db, "shipment", {
      name: "Synthetic sibling",
      purpose: "incoming",
      orderId: ORDER,
    });
    await poll(world);
    expect(world.repeated).toEqual([]);
    expect(await registration(row!.id)).toEqual(before);
  });

  it("reports a rejected Shipment instead of refreshing it", async () => {
    await seedVendors();
    const world = parcelWorld([carrier("ups", UPS), carrier("usps", USPS)]);
    await poll(world);
    const row = await byNumber(UPS);
    const before = await registration(row.id);
    await getDb(ctx.db)
      .insert(decision)
      .values({
        channel: "rejection",
        subject: `shipment:${row.id}`,
        slot: "",
        kind: "reject",
        actorKind: "member",
        actorId: ctx.actor.userId,
      });
    expect((await poll(world)).error).toMatch(/rejected/u);
    expect(world.repeated).toEqual([USPS]);
    expect(await registration(row.id)).toEqual(before);
  });

  it("still carries a repeated Shipment's Purchase to its Shop order and records delivered order mail", async () => {
    const { party } = await seedVendors();
    const seller = await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic shop",
      website: "https://synthetic-shop.example",
    });
    const bought = await insertWithShortcode(ctx.db, "purchase", {
      vendorId: seller.id,
      orderId: "SYN-1001",
      date: day(6),
    });
    const world = parcelWorld([carrier("ups", UPS)]);
    await poll(world);
    const row = await byNumber(UPS);
    await updateShipmentWhere(
      ctx.db,
      { purchaseId: bought.id },
      eq(shipment.id, row.id),
      ctx.actor,
    );
    await poll(world);
    expect(world.repeated).toEqual([]);
    const order = await insertWithShortcode(ctx.db, "shopOrder", {
      ledgerPartyId: party.id,
      shopOrderId: "synthetic-shop-order",
      vendorId: seller.id,
      source: "email",
      displayName: "Synthetic item",
      rawPayload: {},
    });
    const [capture] = await getDb(ctx.db)
      .insert(shipmentSourceCapture)
      .values({
        sourceKey: "shop_order:synthetic-shop-order",
        checksum: "synthetic",
        source: {
          kind: "shop_order",
          shopOrderId: order.shortcode,
          trackingNumber: UPS,
          carrierName: "UPS",
          capturedAt: START.toISOString(),
          content: "{}",
        },
        searchText: UPS,
        shopOrderId: order.id,
        actorUserId: ctx.actor.userId,
      })
      .returning();
    const [scan] = await getDb(ctx.db).select().from(shipmentObservation);
    await getDb(ctx.db).insert(shipmentObservationCapture).values({
      observationId: scan!.id,
      captureId: capture!.id,
      firstSeenAt: START,
      lastSeenAt: START,
    });
    await poll(world);
    expect(world.repeated).toEqual([]);
    const [linked] = await getDb(ctx.db).select().from(shopOrder);
    expect(linked?.linkedPurchaseId).toBe(bought.id);

    const mail = await retainedMailFixture(ctx.db, {
      ledgerPartyId: party.id,
      vendorId: seller.id,
      messageId: "synthetic-delivered",
      checksum: "2".repeat(64),
      subject: "Your order SYN-1001 was delivered",
      bodyText: "Order SYN-1001 has been delivered.",
      receivedAt: world.now,
    });
    const [event] = await getDb(ctx.db)
      .insert(orderMailEvent)
      .values({
        orderMailId: mail.id,
        event: "delivered",
        orderId: "SYN-1001",
        sourceKey: "syn-1001:delivered",
      })
      .returning();
    await publishEmailLinkDecision(ctx.db, {
      emailId: mail.emailId,
      eventId: event!.id,
      purchaseId: bought.id,
      decision: "linked",
      evidenceChecksum: mail.rawChecksum,
      proposedBy: "agent",
      decidedByUserId: ctx.actor.userId,
    });
    await poll(world);
    expect(world.repeated).toEqual([]);
    expect(
      await getDb(ctx.db).$count(
        shipmentObservation,
        like(shipmentObservation.sourceEventKey, "%:delivered"),
      ),
    ).toBe(1);
    await expectNothingLeft(world);
  });

  it("leaves a Shipment on a deleted Purchase, or with a placeholder name, to the full write", async () => {
    await seedVendors();
    const seller = await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic shop",
    });
    const bought = await insertWithShortcode(ctx.db, "purchase", {
      vendorId: seller.id,
      orderId: "SYN-2001",
      date: day(6),
    });
    const box = amazon(ORDER, "SyntheticShipA1");
    const world = parcelWorld([carrier("ups", UPS), box]);
    await poll(world);
    const row = await byNumber(UPS);
    const amazonRow = eq(shipment.orderId, ORDER);
    await getDb(ctx.db)
      .update(shipment)
      .set({ purchaseId: bought.id })
      .where(eq(shipment.id, row.id));
    await getDb(ctx.db)
      .update(shipment)
      .set({ name: "Package" })
      .where(amazonRow);
    await poll(world);
    expect(world.repeated).toEqual([]);
    const [renamed] = await getDb(ctx.db)
      .select()
      .from(shipment)
      .where(amazonRow);
    expect(renamed?.name).toBe(box.description);
    await getDb(ctx.db)
      .update(purchase)
      .set({ deletedAt: new Date() })
      .where(eq(purchase.id, bought.id));
    await poll(world);
    expect(world.repeated).toEqual(["SyntheticShipA1"]);
  });

  it("links a repeated delivery once its order's Purchase arrives", async () => {
    await seedVendors();
    const world = parcelWorld([
      amazon(ORDER, "SyntheticShipA1"),
      carrier("ups", UPS),
    ]);
    await poll(world);
    await poll(world);
    const seller = await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic shop",
    });
    const bought = await insertWithShortcode(ctx.db, "purchase", {
      vendorId: seller.id,
      orderId: ORDER,
      date: day(6),
    });
    await poll(world);
    expect(world.repeated).toEqual([UPS]);
    const [box] = await getDb(ctx.db)
      .select()
      .from(shipment)
      .where(eq(shipment.orderId, ORDER));
    expect(box?.purchaseId).toBe(bought.id);
    const packageHeader = () =>
      getDb(ctx.db).$count(
        shipmentPackageObservation,
        and(
          eq(shipmentPackageObservation.scopeKey, `shipment:${box!.id}`),
          like(shipmentPackageObservation.sourceKey, "carrier_api:parcel:%"),
          sql`${shipmentPackageObservation.values}->>'purchaseId' = ${bought.id}`,
        ),
      );
    expect(await packageHeader()).toBe(0);
    await poll(world);
    expect(world.repeated).toEqual([UPS]);
    expect(await packageHeader()).toBe(1);
    await poll(world);
    expect(world.repeated).toHaveLength(2);
    expect(await packageHeader()).toBe(1);
    await expectNothingLeft(world);
  });

  it("settles registrations by the same claim, account and generation rules", async () => {
    const { party } = await seedVendors();
    const other = await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Synthetic other member",
      kind: "member",
    });
    const numbers = [UPS, "1Z999AA10123456785", "1Z999AA10123456786"] as const;
    const world = parcelWorld(numbers.map((number) => carrier("ups", number)));
    await poll(world);
    const [claimed, registered, foreign] = await Promise.all(
      numbers.map((number) => byNumber(number)),
    );
    const set = (id: string, values: object) =>
      getDb(ctx.db)
        .update(shipmentTrackingRegistration)
        .set(values)
        .where(eq(shipmentTrackingRegistration.shipmentId, id as never));
    await set(claimed!.id, { status: "pending" });
    await set(registered!.id, { status: "registered" });
    await set(foreign!.id, {
      ledgerPartyId: other.id,
      connectionGeneration: 9,
    });
    const target = {
      shipmentId: claimed!.id,
      provider: "parcel" as const,
      ledgerPartyId: party.id,
      carrierCode: "ups",
      trackingNumber: UPS,
      connectionGeneration: 0,
      at: world.now,
    };
    const token = await claimTrackingRegistration(ctx.db, target);
    expect(token).not.toBeNull();
    await poll(world);
    expect(world.repeated).toHaveLength(3);
    // The pull saw it, so the add in flight may no longer settle it.
    expect(await registration(claimed!.id)).toMatchObject({
      status: "synced_from_provider",
      claimToken: null,
    });
    expect(
      await settleTrackingRegistration(ctx.db, {
        ...target,
        token: token!,
        status: "rejected",
        lastError: "late",
        attempted: true,
      }),
    ).toBe(false);
    expect(await registration(registered!.id)).toMatchObject({
      status: "registered",
      ledgerPartyId: party.id,
    });
    expect(await registration(foreign!.id)).toMatchObject({
      ledgerPartyId: other.id,
      connectionGeneration: 9,
      lastSyncedAt: world.now,
    });
    await expectNothingLeft(world);
    // A replaced key releases the rows, and the same pull binds them to the new one.
    world.meta = { ...world.meta, connectionGeneration: 1 };
    await poll(world);
    expect(world.repeated).toHaveLength(3);
    expect(await registration(registered!.id)).toMatchObject({
      status: "synced_from_provider",
      connectionGeneration: 1,
    });
    await expectNothingLeft(world);
  });

  it("applies a scanless completion before the later scan for the same number", async () => {
    await seedVendors();
    const original = carrier("ups", UPS);
    const world = parcelWorld([original]);
    await poll(world);
    world.deliveries = [
      { ...original, status_code: 0, events: [], date_expected: undefined },
      original,
    ];
    expect(await poll(world)).toMatchObject({ error: null, warnings: [] });
    expect(await registration((await byNumber(UPS)).id)).toMatchObject({
      lastParcelStatusCode: 2,
      emptyDeliveredWarning: false,
    });
  });

  it("skips the order-level Amazon delivery after a box arrives earlier in the page", async () => {
    await seedVendors();
    const { extra_information: _box, ...orderLevel } = amazon(ORDER, "none");
    const world = parcelWorld([orderLevel]);
    await poll(world);
    const [row] = await getDb(ctx.db).select().from(shipment);
    const before = await registration(row!.id);
    world.deliveries = [amazon(ORDER, "SyntheticShipA1"), orderLevel];
    expect(await poll(world)).toMatchObject({
      standaloneShipments: 1,
      error: null,
    });
    expect(await registration(row!.id)).toEqual(before);
  });

  it("holds a USPS barcode repeat when retained evidence disputes the printed number", async () => {
    await seedVendors();
    const barcode = `42012345${USPS}`;
    const world = parcelWorld([carrier("usps", barcode)]);
    await poll(world);
    const [row] = await getDb(ctx.db).select().from(shipment);
    const before = await registration(row!.id);
    const disputed = notice(barcode, "FedEx");
    // A held source can dispute the carrier without any Shipment binding.
    await getDb(ctx.db)
      .insert(shipmentSourceCapture)
      .values({
        sourceKey: "tracking_page:synthetic-dispute",
        checksum: "c".repeat(64),
        source: disputed.source,
        searchText: barcode,
        actorUserId: ctx.actor.userId,
      });
    expect(await poll(world)).toMatchObject({ error: null });
    expect(await registration(row!.id)).toEqual(before);
    expect(world.repeated).toEqual([]);
  });

  it("links a later repeat after an earlier one propagates its Purchase to their Shop order", async () => {
    const { party } = await seedVendors();
    const world = parcelWorld([carrier("ups", UPS), carrier("usps", USPS)]);
    await poll(world);
    const first = await byNumber(UPS);
    const next = await byNumber(USPS);
    const db = getDb(ctx.db);
    const seller = await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic shop",
    });
    const order = await insertWithShortcode(ctx.db, "shopOrder", {
      ledgerPartyId: party.id,
      shopOrderId: "synthetic-shared-shop-order",
      vendorId: seller.id,
      source: "email",
      displayName: "Synthetic shared items",
      rawPayload: {},
    });
    const [capture] = await db
      .insert(shipmentSourceCapture)
      .values({
        sourceKey: "shop_order:synthetic-shared-shop-order",
        checksum: "a".repeat(64),
        source: {
          kind: "shop_order",
          shopOrderId: order.shortcode,
          carrierName: null,
          trackingNumber: "",
          capturedAt: START.toISOString(),
          content: "{}",
        },
        shopOrderId: order.id,
        actorUserId: ctx.actor.userId,
      })
      .returning();
    for (const row of [first, next]) {
      const [scan] = await db
        .select()
        .from(shipmentObservation)
        .where(eq(shipmentObservation.shipmentId, row.id))
        .limit(1);
      await db.insert(shipmentObservationCapture).values({
        observationId: scan!.id,
        captureId: capture!.id,
        firstSeenAt: START,
        lastSeenAt: START,
      });
    }
    await updateShipmentWhere(
      ctx.db,
      { orderId: "SYN-LATE-123" },
      eq(shipment.id, first.id),
    );
    const bought = await insertWithShortcode(ctx.db, "purchase", {
      vendorId: seller.id,
      orderId: "SYN-LATE-123",
      date: day(6),
    });
    expect(await poll(world)).toMatchObject({ error: null });
    expect((await byNumber(UPS)).purchaseId).toBe(bought.id);
    const [linked] = await db.select().from(shopOrder);
    expect(linked?.linkedPurchaseId).toBe(bought.id);
    expect((await byNumber(USPS)).purchaseId).toBe(bought.id);
  });

  it("makes progress on a second Purchase when the first fills the delivered mail limit", async () => {
    const { party } = await seedVendors();
    const seller = await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic shop",
    });
    const crowded = await insertWithShortcode(ctx.db, "purchase", {
      vendorId: seller.id,
      orderId: "SYN-CROWDED-1",
      date: day(6),
    });
    const eligible = await insertWithShortcode(ctx.db, "purchase", {
      vendorId: seller.id,
      orderId: "SYN-ELIGIBLE-2",
      date: day(6),
    });
    const other = "1Z999AA10123456785";
    const world = parcelWorld([
      carrier("ups", UPS),
      carrier("ups", other),
      carrier("usps", USPS),
    ]);
    await poll(world);
    for (const [number, bought] of [
      [UPS, crowded],
      [other, crowded],
      [USPS, eligible],
    ] as const) {
      await updateShipmentWhere(
        ctx.db,
        { purchaseId: bought.id },
        eq(shipment.id, (await byNumber(number)).id),
      );
    }
    const mail = [];
    for (let index = 0; index < 51; index++) {
      mail.push(
        await retainedMailFixture(ctx.db, {
          ledgerPartyId: party.id,
          vendorId: seller.id,
          messageId: `synthetic-delivered-${index}`,
          checksum: index.toString(16).padStart(64, "0"),
          bodyText: "Your package was delivered.",
          receivedAt: world.now,
        }),
      );
    }
    // The combined lookup sorts by Email ID. Its first 50 pairs all belong to
    // the order with two open packages, so those messages cannot be attributed.
    const sorted = mail.toSorted((a, b) => a.emailId.localeCompare(b.emailId));
    for (const [index, message] of sorted.entries()) {
      const bought = index < 50 ? crowded : eligible;
      const [event] = await getDb(ctx.db)
        .insert(orderMailEvent)
        .values({
          orderMailId: message.id,
          event: "delivered",
          orderId: bought.orderId,
          sourceKey: `synthetic-delivered:${index}`,
        })
        .returning();
      await publishEmailLinkDecision(ctx.db, {
        emailId: message.emailId,
        eventId: event!.id,
        purchaseId: bought.id,
        decision: "linked",
        evidenceChecksum: message.rawChecksum,
        proposedBy: "agent",
        decidedByUserId: ctx.actor.userId,
      });
    }
    expect(await poll(world)).toMatchObject({ error: null });
    const delivered = await getDb(ctx.db)
      .select({ shipmentId: shipmentObservation.shipmentId })
      .from(shipmentObservation)
      .where(like(shipmentObservation.sourceEventKey, "%:delivered"));
    expect(delivered).toEqual([{ shipmentId: (await byNumber(USPS)).id }]);
  });

  it("keeps the first batch committed when the next one retries per delivery", async () => {
    await seedVendors();
    const world = parcelWorld(
      Array.from({ length: 52 }, (_, index) =>
        carrier("ups", `1Z999AA1012345${String(index).padStart(4, "0")}`, 1),
      ),
    );
    await poll(world);
    const db = getDb(ctx.db);
    await db.execute(sql`CREATE TABLE parcel_repeat_write_log (tracking text)`);
    await db.execute(sql`
      CREATE FUNCTION record_test_parcel_update() RETURNS trigger AS $$
      BEGIN
        IF (SELECT count(*) FROM written) > 1
          AND EXISTS (SELECT 1 FROM written WHERE "trackingNumber" LIKE '%0051')
        THEN
          RAISE EXCEPTION 'synthetic batch failure';
        END IF;
        INSERT INTO parcel_repeat_write_log SELECT "trackingNumber" FROM written;
        RETURN NULL;
      END $$ LANGUAGE plpgsql`);
    await db.execute(sql`
      CREATE TRIGGER log_test_parcel_update AFTER UPDATE ON "ShipmentTrackingRegistration"
      REFERENCING NEW TABLE AS written FOR EACH STATEMENT EXECUTE FUNCTION record_test_parcel_update()`);
    try {
      expect(await poll(world)).toMatchObject({ error: null });
      const writes = await db.execute<{ tracking: string; writes: number }>(
        sql`
        SELECT tracking, count(*)::int AS writes FROM parcel_repeat_write_log GROUP BY tracking`,
        "objects",
      );
      expect(writes).toHaveLength(52);
      expect(new Set(writes.map((row) => row.writes))).toEqual(new Set([1]));
      expect(world.repeated).toHaveLength(50);
    } finally {
      await db.execute(
        sql`DROP TRIGGER log_test_parcel_update ON "ShipmentTrackingRegistration"`,
      );
      await db.execute(sql`DROP FUNCTION record_test_parcel_update()`);
      await db.execute(sql`DROP TABLE parcel_repeat_write_log`);
    }
  });

  it("reports a failed late link and still links an unrelated repeat", async () => {
    await seedVendors();
    const seller = await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic shop",
    });
    const world = parcelWorld([carrier("ups", UPS), carrier("usps", USPS)]);
    await poll(world);
    const left = await byNumber(UPS);
    const right = await byNumber(USPS);
    for (const [row, orderId] of [
      [left, "SYN-LINK-1"],
      [right, "SYN-LINK-2"],
    ] as const) {
      await updateShipmentWhere(ctx.db, { orderId }, eq(shipment.id, row.id));
      await insertWithShortcode(ctx.db, "purchase", {
        vendorId: seller.id,
        orderId,
        date: day(6),
      });
    }
    const db = getDb(ctx.db);
    await db.execute(sql`
      CREATE FUNCTION refuse_test_parcel_link() RETURNS trigger AS $$
      BEGIN
        IF NEW."orderId" = 'SYN-LINK-1' AND NEW."purchaseId" IS NOT NULL THEN
          RAISE EXCEPTION 'synthetic link failure';
        END IF;
        RETURN NEW;
      END $$ LANGUAGE plpgsql`);
    await db.execute(sql`
      CREATE TRIGGER refuse_test_parcel_link BEFORE UPDATE OF "purchaseId" ON "Shipment"
      FOR EACH ROW EXECUTE FUNCTION refuse_test_parcel_link()`);
    try {
      const before = await registration(left.id);
      const summary = await poll(world);
      expect(summary.error).toMatch(/1 deliveries failed/u);
      const receipts = await db
        .select()
        .from(parcelSyncReceipt)
        .where(eq(parcelSyncReceipt.error, summary.error!));
      expect(receipts).toHaveLength(1);
      expect(receipts[0]).toMatchObject({
        deliveriesSeen: 2,
        updatedShipments: 0,
        standaloneShipments: 0,
        warning: null,
      });
      expect((await byNumber(UPS)).purchaseId).toBeNull();
      expect((await byNumber(USPS)).purchaseId).not.toBeNull();
      expect(await registration(left.id)).toEqual(before);
      expect(await registration(right.id)).toMatchObject({
        lastSyncedAt: world.now,
      });
    } finally {
      await db.execute(sql`DROP TRIGGER refuse_test_parcel_link ON "Shipment"`);
      await db.execute(sql`DROP FUNCTION refuse_test_parcel_link()`);
    }
  });

  it("retains the package's observed Purchase before a member releases their override", async () => {
    await seedVendors();
    const world = parcelWorld([carrier("ups", UPS)]);
    await poll(world);
    await runParcelSync(
      ctx.db,
      "burst",
      {},
      { ...world.ports, recordRepeats: fullWrites },
    );
    const row = await byNumber(UPS);
    const seller = await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic shop",
    });
    const bought = await insertWithShortcode(ctx.db, "purchase", {
      vendorId: seller.id,
      date: day(6),
    });
    await updateShipmentWhere(
      ctx.db,
      { purchaseId: bought.id },
      eq(shipment.id, row.id),
      ctx.actor,
    );
    await poll(world);
    const db = getDb(ctx.db);
    await db.insert(decision).values({
      channel: "assignment",
      subject: `shipment:${row.id}`,
      slot: "purchaseId",
      kind: "release",
      actorKind: "member",
      actorId: ctx.actor.userId,
      at: new Date(Date.now() + 60_000),
    });
    await reconcileShipment(ctx.db, `shipment:${row.id}`, {
      existingShipmentId: row.id,
    });
    expect((await byNumber(UPS)).purchaseId).toBe(bought.id);
    await poll(world);
    expect(world.repeated).toEqual([UPS]);
  });

  it.each([0, 1])(
    "keeps the newer registration when a delayed repeat finishes after generation %i",
    async (generation) => {
      await seedVendors();
      const world = parcelWorld([carrier("ups", UPS)]);
      await poll(world);
      const row = await byNumber(UPS);
      const entered = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const oldPoll = runParcelSync(
        ctx.db,
        "burst",
        {},
        {
          ...world.ports,
          now: () => world.now,
          fetch: async () => {
            entered.resolve();
            await release.promise;
            return Response.json({
              success: true,
              deliveries: [carrier("ups", UPS)],
            });
          },
        },
      );
      try {
        await entered.promise;
        world.meta = { ...world.meta, connectionGeneration: generation };
        world.deliveries = [
          {
            ...carrier("ups", UPS),
            status_code: 0,
            events: [],
            date_expected: undefined,
          },
        ];
        expect(await poll(world)).toMatchObject({ error: null });
      } finally {
        release.resolve();
        await oldPoll;
      }
      expect(await registration(row.id)).toMatchObject({
        status: "synced_from_provider",
        connectionGeneration: generation,
        lastSyncedAt: world.now,
        lastParcelStatusCode: 0,
        emptyDeliveredWarning: true,
      });
      const newest = await registration(row.id);
      // Give stale key metadata a newer clock so only the generation can fence it.
      world.meta = { ...world.meta, connectionGeneration: 0 };
      world.deliveries = [carrier("ups", UPS)];
      const [replayed] = await runParcelSync(
        ctx.db,
        "burst",
        {},
        {
          ...world.ports,
          now: () =>
            new Date(
              world.now.getTime() + (generation === 1 ? 1 : -1) * 60_000,
            ),
        },
      );
      expect(replayed?.error).toBeNull();
      expect(await registration(row.id)).toEqual(newest);
    },
  );

  it("keeps UTC observation and capture sightings on an older full replay in a non-UTC session", async () => {
    await seedVendors();
    const world = parcelWorld([carrier("ups", UPS)]);
    await poll(world);
    await poll(world);
    const newest = world.now;
    const earliest = new Date(newest.getTime() - 60 * 60_000);
    const [summary] = await withTransactionDatabase(ctx.db, async (tx) => {
      await getDb(tx).execute(sql`SET LOCAL TIME ZONE 'Pacific/Auckland'`);
      return runParcelSync(
        tx,
        "burst",
        {},
        {
          ...world.ports,
          now: () => earliest,
          recordRepeats: fullWrites,
        },
      );
    });
    expect(summary).toMatchObject({ error: null, updatedShipments: 0 });
    const db = getDb(ctx.db);
    const observations = await db.select().from(shipmentObservation);
    const captures = await db.select().from(shipmentObservationCapture);
    expect(observations.length).toBeGreaterThan(0);
    expect(captures).toHaveLength(observations.length);
    for (const row of [...observations, ...captures])
      expect(row).toMatchObject({ firstSeenAt: earliest, lastSeenAt: newest });
    expect(await registration((await byNumber(UPS)).id)).toMatchObject({
      lastSyncedAt: newest,
    });
  });

  it("agrees when two polls overlap and never moves seen times back", async () => {
    await seedVendors();
    const world = parcelWorld([
      carrier("ups", UPS),
      carrier("usps", USPS),
      amazon(ORDER, "SyntheticShipA1"),
    ]);
    await poll(world);
    world.now = new Date(world.now.getTime() + 15 * 60_000);
    const results = await Promise.all(
      [0, 1].map(() => runParcelSync(ctx.db, "burst", {}, world.ports)),
    );
    for (const [summary] of results)
      expect(summary).toMatchObject({
        updatedShipments: 0,
        standaloneShipments: 0,
        error: null,
      });
    await expectNothingLeft(world);
    const newest = world.now;
    world.now = new Date(newest.getTime() - 5 * 60_000);
    await runParcelSync(ctx.db, "burst", {}, world.ports);
    for (const row of await getDb(ctx.db).select().from(shipmentObservation))
      expect(row.lastSeenAt).toEqual(newest);
    for (const row of await getDb(ctx.db)
      .select()
      .from(shipmentObservationCapture))
      expect(row.lastSeenAt).toEqual(newest);
    expect(await getDb(ctx.db).$count(shipmentSourceCapture)).toBe(3);
  });
});
