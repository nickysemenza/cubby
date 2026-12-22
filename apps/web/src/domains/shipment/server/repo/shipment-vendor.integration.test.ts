import type { ShipmentId, VendorId } from "@cubby/schemas/identifiers";
import { eq, sql } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import { getDb } from "~/server/db/helpers/core";
import {
  shipment,
  shipmentObservation,
  shipmentObservationCapture,
  shipmentSourceCapture,
  shipmentSourcePackage,
} from "~/server/db/schema";

import { shipmentSellerComputedSql } from "./shipment-vendor";

const seenAt = new Date("2026-06-10T10:00:00Z");

describe("batch-scoped Shipment sellers", () => {
  const ctx = withTestDb();

  async function insertShipment(tracking: string, vendorId?: VendorId) {
    const purchase = vendorId
      ? await insertFieldsFixture(ctx.db, "purchase", {
          vendorId,
          date: "2026-06-01",
        })
      : null;
    const row = await insertFieldsFixture(ctx.db, "shipment", {
      name: `Synthetic ${tracking}`,
      purpose: "incoming",
      ...(purchase ? { purchaseId: purchase.id } : {}),
    });
    await getDb(ctx.db)
      .update(shipment)
      .set({ trackingNumber: tracking })
      .where(eq(shipment.id, row.id));
    return row.id;
  }

  async function insertSms(tracking: string) {
    const [row] = await getDb(ctx.db)
      .insert(shipmentSourceCapture)
      .values({
        sourceKey: `syn:sms:${tracking}`,
        source: {
          kind: "sms_message",
          externalKey: `msg-${tracking}`,
          sender: "10001",
          sentAt: { kind: "date", value: "2026-06-10" },
          capturedAt: "2026-06-10T10:00:00.000Z",
          content: `ACME GOODS delivered ${tracking}`,
        },
        checksum: `chk-${tracking}`,
        actorUserId: ctx.actor.userId,
        searchText: `ACMEGOODSDELIVERED${tracking}`,
      })
      .returning({
        id: shipmentSourceCapture.id,
        sourceKey: shipmentSourceCapture.sourceKey,
      });
    return row!;
  }

  async function observe(
    capture: Awaited<ReturnType<typeof insertSms>>,
    shipmentId: ShipmentId,
    tracking: string,
  ) {
    const q = getDb(ctx.db);
    const key = `${capture.sourceKey}:${tracking}`;
    const [pkg] = await q
      .insert(shipmentSourcePackage)
      .values({ sourceKey: capture.sourceKey, packageKey: key, shipmentId })
      .returning({ id: shipmentSourcePackage.id });
    const [observation] = await q
      .insert(shipmentObservation)
      .values({
        shipmentId,
        sourceCaptureId: capture.id,
        sourceKey: capture.sourceKey,
        sourcePackageId: pkg!.id,
        occurrenceKey: key,
        fingerprint: key,
        event: {
          sourceEventKey: null,
          kind: "delivered",
          time: { kind: "date", value: "2026-06-10" },
          timeBasis: "stated_event",
          rawStatus: "Delivered",
          location: null,
          carrierId: null,
          carrierName: null,
          trackingNumber: tracking,
        },
        firstSeenAt: seenAt,
        lastSeenAt: seenAt,
      })
      .returning({ id: shipmentObservation.id });
    await q.insert(shipmentObservationCapture).values({
      observationId: observation!.id,
      captureId: capture.id,
      firstSeenAt: seenAt,
      lastSeenAt: seenAt,
    });
  }

  const sellerOf = async (id: ShipmentId, batch?: readonly ShipmentId[]) => {
    const { rows } = await getDb(ctx.db).execute<{ seller: string | null }>(
      sql`SELECT seller_id AS seller FROM (${shipmentSellerComputedSql(batch)}) computed WHERE id = ${id}`,
    );
    return rows[0]?.seller;
  };

  it("learns from Shipments outside the batch and counts every tracking number a batch capture reaches", async () => {
    const seller = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Acme Goods",
    });
    for (const tracking of ["100000000001", "100000000002"])
      await observe(
        await insertSms(tracking),
        await insertShipment(tracking, seller.id),
        tracking,
      );
    const single = await insertShipment("100000000003");
    await observe(await insertSms("100000000003"), single, "100000000003");
    const shared = await insertShipment("100000000004");
    const outside = await insertShipment("100000000005");
    const sharedCapture = await insertSms("100000000004");
    await observe(sharedCapture, shared, "100000000004");

    // Alone on its capture, the Shipment resolves through the learned rule.
    expect(await sellerOf(single, [single])).toBe(seller.id);
    expect(await sellerOf(shared, [shared])).toBe(seller.id);

    // An out-of-batch Shipment with another tracking number disqualifies it.
    await observe(sharedCapture, outside, "100000000005");
    expect(await sellerOf(shared, [shared])).toBeNull();
    expect(await sellerOf(shared, [shared, single])).toBeNull();
    expect(await sellerOf(single, [shared, single])).toBe(seller.id);

    // The unscoped rebuild agrees.
    expect(await sellerOf(shared)).toBeNull();
    expect(await sellerOf(single)).toBe(seller.id);
  });
});
