import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import { eq } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { normalizeOrderKey } from "~/domains/purchase-money/server/repo/order-identity";
import { convergeShipmentsPage } from "~/domains/shipment/server/repo/evidence";
import { relinkUnlinkedShopOrdersPage } from "~/domains/shop/server/operations/order-relink";
import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import { setCfEnv } from "~/server/cf-env";
import { getDb } from "~/server/db/helpers/core";
import { observabilitySnapshot } from "~/server/db/observability-schema";
import {
  purchase,
  shipment,
  shipmentObservation,
  shipmentSourceCapture,
  shipmentSourcePackage,
  shopOrder,
} from "~/server/db/schema";

import {
  clearTargetedRepairHintsBefore,
  recordMorningSweepCatches,
  recordTargetedHintsFromDerivedWrites,
  recordTargetedRepairHints,
  runTargetedRepair,
  TARGETED_REPAIR_MORNING_MISSES_KEY,
  TARGETED_REPAIR_PENDING_KEY,
} from "./targeted-repair";

const ctx = withTestDb();

afterEach(() => {
  setCfEnv(undefined);
  vi.restoreAllMocks();
});

async function readPendingStore() {
  const [row] = await getDb(ctx.db)
    .select({ payload: observabilitySnapshot.payload })
    .from(observabilitySnapshot)
    .where(eq(observabilitySnapshot.key, TARGETED_REPAIR_PENDING_KEY))
    .limit(1);
  return row?.payload as
    | {
        active: { purchaseIds: string[]; fullFallback: boolean } | null;
        queued: {
          purchaseIds: string[];
          orderKeys: string[];
          senders: string[];
          fullFallback: boolean;
          enqueuedAt: string | null;
        };
      }
    | undefined;
}

describe("targeted-repair durable store and differential parity", () => {
  it("coalesces bursts of hints into one deduplicated pass and handles concurrent arrivals during active work", async () => {
    const p1 = crypto.randomUUID();
    const p2 = crypto.randomUUID();
    const p3 = crypto.randomUUID();

    // Burst of 10 overlapping hint writes coalesces into one queued bucket.
    for (let i = 0; i < 5; i += 1) {
      await recordTargetedRepairHints(
        ctx.db,
        {
          purchaseIds: [p1, p2],
          orderKeys: ["syn-ord-001", "SYN-ORD-001"],
          senders: ["Orders <orders@synthetic-shop.example>"],
        },
        { wake: false },
      );
    }

    const store = await readPendingStore();
    expect(store?.active).toBeNull();
    expect(store?.queued.purchaseIds).toEqual([p1, p2]);
    expect(store?.queued.orderKeys).toEqual([normalizeOrderKey("syn-ord-001")]);
    expect(store?.queued.senders).toEqual(["orders@synthetic-shop.example"]);

    // Run targeted pass — drains p1 & p2 and clears active.
    const firstRun = await runTargetedRepair(ctx.db);
    expect(firstRun.ran).toBe(true);
    expect(firstRun.fallbackToFull).toBe(false);
    expect(firstRun.more).toBe(false);

    // Simulate a crash halfway: active bucket still populated while a new write queues p3.
    await getDb(ctx.db)
      .update(observabilitySnapshot)
      .set({
        payload: {
          active: {
            purchaseIds: [p1],
            vendorIds: [],
            senders: [],
            orderKeys: [],
            trackingNumbers: [],
            shipmentIds: [],
            emailIds: [],
            shopOrderIds: [],
            transactionIds: [],
            productIds: [],
            fullFallback: false,
            enqueuedAt: new Date().toISOString(),
          },
          queued: {
            purchaseIds: [p3],
            vendorIds: [],
            senders: [],
            orderKeys: [],
            trackingNumbers: [],
            shipmentIds: [],
            emailIds: [],
            shopOrderIds: [],
            transactionIds: [],
            productIds: [],
            fullFallback: false,
            enqueuedAt: new Date().toISOString(),
          },
        },
      })
      .where(eq(observabilitySnapshot.key, TARGETED_REPAIR_PENDING_KEY));

    // Retry resumes active (p1), clears active, and reports `more: true` for queued (p3).
    const resumed = await runTargetedRepair(ctx.db);
    expect(resumed.ran).toBe(true);
    expect(resumed.more).toBe(true);

    // Second pass drains queued (p3) and leaves store empty.
    const drained = await runTargetedRepair(ctx.db);
    expect(drained.ran).toBe(true);
    expect(drained.more).toBe(false);

    const idle = await runTargetedRepair(ctx.db);
    expect(idle.ran).toBe(false);
  });

  it("escalates broad writes or overflowing hint buckets to full sweep fallback", async () => {
    await recordTargetedHintsFromDerivedWrites(
      ctx.db,
      [],
      new Set(["Purchase"]),
    );
    const store = await readPendingStore();
    expect(store?.queued.fullFallback).toBe(true);

    const result = await runTargetedRepair(ctx.db);
    expect(result.ran).toBe(false);
    expect(result.fallbackToFull).toBe(true);
  });

  it("drops stale hints predating a morning full sweep while preserving newer hints and recording morning catches", async () => {
    const oldPurchase = crypto.randomUUID();
    const newPurchase = crypto.randomUUID();
    const beforeSweep = new Date("2026-07-01T14:00:00Z");
    const sweepStarted = "2026-07-01T14:05:00.000Z";
    const afterSweep = new Date("2026-07-01T14:10:00Z");

    await recordTargetedRepairHints(
      ctx.db,
      { purchaseIds: [oldPurchase] },
      { wake: false, now: beforeSweep },
    );
    await clearTargetedRepairHintsBefore(ctx.db, sweepStarted);
    expect((await readPendingStore())?.queued.purchaseIds).toEqual([]);

    await recordTargetedRepairHints(
      ctx.db,
      { purchaseIds: [newPurchase] },
      { wake: false, now: afterSweep },
    );
    await clearTargetedRepairHintsBefore(ctx.db, sweepStarted);
    expect((await readPendingStore())?.queued.purchaseIds).toEqual([
      newPurchase,
    ]);

    await recordMorningSweepCatches(
      ctx.db,
      { shipments: 2, likely_duplicates: 0, finance_duplicates: 1 },
      afterSweep,
    );
    const [misses] = await getDb(ctx.db)
      .select({ payload: observabilitySnapshot.payload })
      .from(observabilitySnapshot)
      .where(eq(observabilitySnapshot.key, TARGETED_REPAIR_MORNING_MISSES_KEY))
      .limit(1);
    const days = (
      misses?.payload as { days: Record<string, Record<string, number>> }
    )?.days;
    expect(days?.["2026-07-01"]).toEqual({
      shipments: 2,
      finance_duplicates: 1,
    });
  });

  it("matches full sweep parity on reversed arrival (shipment before purchase)", async () => {
    const q = getDb(ctx.db);
    const vendorRow = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic Parcel Store",
      website: "https://parcel-store.example",
    });
    const member = await insertFieldsFixture(ctx.db, "ledgerParty", {
      name: "Synthetic Parcel Member",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const at = new Date();
    const today = at.toISOString().slice(0, 10);

    const seedReversedScenario = async (suffix: string, hexChar: string) => {
      const orderNum = `SYN-REV-${suffix}`;
      const tracking = `1Z999AA10123456${suffix}`;
      // Shipment arrives first via a ShopOrder capture before Purchase exists.
      const createdShipment = await insertFieldsFixture(ctx.db, "shipment", {
        name: `Synthetic Parcel ${suffix}`,
        purpose: "incoming",
        purchaseId: null,
        purchaseAssociationReviewed: false,
      });
      const createdShopOrder = await insertFieldsFixture(ctx.db, "shopOrder", {
        ledgerPartyId: member.id,
        vendorId: vendorRow.id,
        shopOrderId: `synthetic-rev-order-${suffix}`,
        source: "shopify",
        displayName: `Order #${orderNum}`,
        sellerName: "Synthetic Parcel Store",
        placedAt: at,
        currency: "USD",
        total: 4200n,
        rawPayload: { order_number: orderNum },
      });
      const sourceKey = `shop_order:synthetic-rev-${suffix}`;
      const [capture] = await q
        .insert(shipmentSourceCapture)
        .values({
          sourceKey,
          checksum: hexChar.repeat(64),
          shopOrderId: createdShopOrder.id,
          actorUserId: ctx.actor.userId,
          searchText: `${orderNum} ${tracking}`
            .replaceAll(/\s+/gu, "")
            .toUpperCase(),
          source: {
            kind: "shop_order",
            shopOrderId: parseShortcodeFor(
              "shopOrder",
              createdShopOrder.shortcode,
            ),
            capturedAt: at.toISOString(),
            trackingNumber: tracking,
            carrierName: null,
            content: "{}",
          },
        })
        .returning();
      const [pkg] = await q
        .insert(shipmentSourcePackage)
        .values({
          sourceKey,
          packageKey: "pkg-1",
          shipmentId: createdShipment.id,
        })
        .returning();
      await q.insert(shipmentObservation).values({
        shipmentId: createdShipment.id,
        sourceCaptureId: capture!.id,
        sourceKey,
        sourcePackageId: pkg!.id,
        occurrenceKey: `occ-rev-${suffix}`,
        fingerprint: `fp-rev-${suffix}`,
        event: {
          sourceEventKey: null,
          kind: "in_transit",
          time: { kind: "date", value: today },
          timeBasis: "stated_event",
          rawStatus: "In transit",
          location: null,
          carrierId: null,
          carrierName: null,
          trackingNumber: tracking,
        },
        firstSeenAt: at,
        lastSeenAt: at,
      });
      await q
        .update(shipment)
        .set({ trackingNumber: tracking })
        .where(eq(shipment.id, createdShipment.id));

      // Purchase arrives later with the matching order number and owner.
      const createdPurchase = await insertFieldsFixture(ctx.db, "purchase", {
        vendorId: vendorRow.id,
        purchaserOverrideId: member.id,
        date: today,
        orderId: orderNum,
        statedTotal: 4200n,
      });
      await q
        .update(shopOrder)
        .set({ linkedPurchaseId: createdPurchase.id })
        .where(eq(shopOrder.id, createdShopOrder.id));

      return {
        shipmentId: createdShipment.id,
        purchaseId: createdPurchase.id,
        orderNum,
      };
    };

    // Case A: targeted repair
    const a = await seedReversedScenario("A10", "a");
    await recordTargetedRepairHints(
      ctx.db,
      { purchaseIds: [a.purchaseId], orderKeys: [a.orderNum] },
      { wake: false },
    );
    await runTargetedRepair(ctx.db);

    const [shipA] = await q
      .select({ purchaseId: shipment.purchaseId })
      .from(shipment)
      .where(eq(shipment.id, a.shipmentId));

    // Case B: full sweep on identical fixture
    const b = await seedReversedScenario("B20", "b");
    await convergeShipmentsPage(ctx.db, null);

    const [shipB] = await q
      .select({ purchaseId: shipment.purchaseId })
      .from(shipment)
      .where(eq(shipment.id, b.shipmentId));

    expect(shipB?.purchaseId).toBe(b.purchaseId);
    expect(shipA?.purchaseId).toBe(a.purchaseId);
  });

  it("matches full sweep parity on deleted and replaced orders for ShopOrder relinking", async () => {
    const q = getDb(ctx.db);
    const vendorRow = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic Shop Merchant",
      website: "https://shop-merchant.example",
    });
    const member = await insertFieldsFixture(ctx.db, "ledgerParty", {
      name: "Synthetic Member",
      kind: "member",
      userId: ctx.actor.userId,
    });

    const seedShopRelink = async (suffix: string) => {
      const orderNum = `SYN-SHO-${suffix}`;
      const oldPurchase = await insertFieldsFixture(ctx.db, "purchase", {
        vendorId: vendorRow.id,
        purchaserOverrideId: member.id,
        date: "2026-07-02",
        orderId: orderNum,
        statedTotal: 2500n,
      });
      const so = await insertFieldsFixture(ctx.db, "shopOrder", {
        ledgerPartyId: member.id,
        shopOrderId: `shop-order-${suffix}`,
        source: "shopify",
        displayName: `Order #${orderNum}`,
        sellerName: "Synthetic Shop Merchant",
        vendorId: vendorRow.id,
        linkedPurchaseId: oldPurchase.id,
        currency: "USD",
        total: 2500n,
        placedAt: new Date("2026-07-02T12:00:00Z"),
        rawPayload: { order_number: orderNum },
      });
      // Soft-delete the old purchase and create a replacement order with the same order number.
      await q
        .update(purchase)
        .set({ deletedAt: new Date() })
        .where(eq(purchase.id, oldPurchase.id));
      const newPurchase = await insertFieldsFixture(ctx.db, "purchase", {
        vendorId: vendorRow.id,
        purchaserOverrideId: member.id,
        date: "2026-07-02",
        orderId: orderNum,
        statedTotal: 2500n,
      });
      return {
        shopOrderId: so.id,
        oldPurchaseId: oldPurchase.id,
        newPurchaseId: newPurchase.id,
        orderNum,
      };
    };

    // Case A: targeted repair
    const a = await seedShopRelink("A100");
    await recordTargetedRepairHints(
      ctx.db,
      {
        purchaseIds: [a.oldPurchaseId, a.newPurchaseId],
        orderKeys: [a.orderNum],
      },
      { wake: false },
    );
    await runTargetedRepair(ctx.db);
    const [soA] = await q
      .select({ linkedPurchaseId: shopOrder.linkedPurchaseId })
      .from(shopOrder)
      .where(eq(shopOrder.id, a.shopOrderId));

    // Case B: full sweep
    const b = await seedShopRelink("B200");
    await relinkUnlinkedShopOrdersPage(ctx.db, null);
    const [soB] = await q
      .select({ linkedPurchaseId: shopOrder.linkedPurchaseId })
      .from(shopOrder)
      .where(eq(shopOrder.id, b.shopOrderId));

    expect(soB?.linkedPurchaseId).toBe(b.newPurchaseId);
    expect(soA?.linkedPurchaseId).toBe(a.newPurchaseId);
  });

  it("links a shipment via hyphenated hint matching JSONB extraTrackingNumbers, escalates >250 related-ID overflow, and persists crash-safe fullFallback", async () => {
    const q = getDb(ctx.db);
    // 1. Hyphenated tracking hint matches JSONB extraTrackingNumbers and links the shipment.
    const vendorRow = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic Extra Tracking Store",
      website: "https://extra-tracking.example",
    });
    const member = await insertFieldsFixture(ctx.db, "ledgerParty", {
      name: "Synthetic Extra Tracking Member",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const at = new Date();
    const today = at.toISOString().slice(0, 10);
    const orderNum = "SYN-EXTRA-999";
    const extraTracking = "1Z999AA10123456999";
    const createdShipment = await insertFieldsFixture(ctx.db, "shipment", {
      name: "Synthetic Extra Tracking Parcel",
      purpose: "incoming",
      purchaseId: null,
      purchaseAssociationReviewed: false,
    });
    const createdShopOrder = await insertFieldsFixture(ctx.db, "shopOrder", {
      ledgerPartyId: member.id,
      vendorId: vendorRow.id,
      shopOrderId: "synthetic-extra-order-999",
      source: "shopify",
      displayName: `Order #${orderNum}`,
      sellerName: "Synthetic Extra Tracking Store",
      placedAt: at,
      currency: "USD",
      total: 1900n,
      rawPayload: { order_number: orderNum },
    });
    const sourceKey = "shop_order:synthetic-extra-999";
    const [capture] = await q
      .insert(shipmentSourceCapture)
      .values({
        sourceKey,
        checksum: "e".repeat(64),
        shopOrderId: createdShopOrder.id,
        actorUserId: ctx.actor.userId,
        searchText: `${orderNum} ${extraTracking}`
          .replaceAll(/\s+/gu, "")
          .toUpperCase(),
        source: {
          kind: "shop_order",
          shopOrderId: parseShortcodeFor(
            "shopOrder",
            createdShopOrder.shortcode,
          ),
          capturedAt: at.toISOString(),
          trackingNumber: "1Z999AA10100000001",
          carrierName: null,
          content: "{}",
        },
      })
      .returning();
    const [pkg] = await q
      .insert(shipmentSourcePackage)
      .values({
        sourceKey,
        packageKey: "pkg-extra-1",
        shipmentId: createdShipment.id,
      })
      .returning();
    await q.insert(shipmentObservation).values({
      shipmentId: createdShipment.id,
      sourceCaptureId: capture!.id,
      sourceKey,
      sourcePackageId: pkg!.id,
      occurrenceKey: "occ-extra-999",
      fingerprint: "fp-extra-999",
      event: {
        sourceEventKey: null,
        kind: "in_transit",
        time: { kind: "date", value: today },
        timeBasis: "stated_event",
        rawStatus: "In transit",
        location: null,
        carrierId: null,
        carrierName: null,
        trackingNumber: "1Z999AA10100000001",
      },
      firstSeenAt: at,
      lastSeenAt: at,
    });
    await q
      .update(shipment)
      .set({
        trackingNumber: "1Z999AA10100000001",
        extraTrackingNumbers: [
          {
            carrierId: null,
            carrierName: "UPS",
            trackingNumber: extraTracking,
          },
        ],
      })
      .where(eq(shipment.id, createdShipment.id));
    const createdPurchase = await insertFieldsFixture(ctx.db, "purchase", {
      vendorId: vendorRow.id,
      purchaserOverrideId: member.id,
      date: today,
      orderId: orderNum,
      statedTotal: 1900n,
    });
    await q
      .update(shopOrder)
      .set({ linkedPurchaseId: createdPurchase.id })
      .where(eq(shopOrder.id, createdShopOrder.id));

    await recordTargetedRepairHints(
      ctx.db,
      { trackingNumbers: ["1Z-999-AA1-0123-456999"] },
      { wake: false },
    );
    const trackingRun = await runTargetedRepair(ctx.db);
    expect(trackingRun.ran).toBe(true);
    expect(trackingRun.fallbackToFull).toBe(false);
    const [linkedShipment] = await q
      .select({ purchaseId: shipment.purchaseId })
      .from(shipment)
      .where(eq(shipment.id, createdShipment.id));
    expect(linkedShipment?.purchaseId).toBe(createdPurchase.id);

    // 2. Burst of 251 Expense IDs escalates to fullFallback BEFORE slicing.
    const burstIds = Array.from({ length: 251 }, () => crypto.randomUUID());
    await recordTargetedHintsFromDerivedWrites(ctx.db, [
      {
        table: "Expense",
        ids: burstIds,
        columns: ["purchaseId"],
        created: false,
        broad: false,
      },
    ]);
    const afterBurst = await readPendingStore();
    expect(afterBurst?.queued.fullFallback).toBe(true);

    // 3. Running targeted repair on fullFallback leaves active.fullFallback persisted
    // so a crash before the full walk starts cannot erase the obligation.
    const fallback1 = await runTargetedRepair(ctx.db);
    expect(fallback1.fallbackToFull).toBe(true);
    expect((await readPendingStore())?.active?.fullFallback).toBe(true);

    const fallback2 = await runTargetedRepair(ctx.db);
    expect(fallback2.fallbackToFull).toBe(true);

    // Only once the full walk starts after enqueuedAt and completes does it clear.
    await clearTargetedRepairHintsBefore(
      ctx.db,
      new Date(Date.now() + 60_000).toISOString(),
    );
    expect((await readPendingStore())?.active).toBeNull();
    expect((await readPendingStore())?.queued.fullFallback).toBe(false);
  });
});
