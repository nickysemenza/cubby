import type { ShipmentEvidence } from "@cubby/schemas/shipment-evidence";
import { eq, inArray } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { getDb } from "~/server/db/helpers/core";
import {
  qualitySnapshot,
  shipment,
  shipmentObservation,
  shipmentReadSnapshot,
} from "~/server/db/schema";
import { recordShipmentEvidence } from "~/server/domains/shipment/repo/evidence";
import { derivedComputes } from "~/server/workflows/derived-computes";

import { refreshDerivedForWrite } from "./refresh";

const SHIPMENT_TARGETS = ["shipment.eventSummary", "shipment.dataQuality"];

const packet = (number: string, days: string[]): ShipmentEvidence => ({
  shipmentId: null,
  sourceShipmentKey: number,
  distinctPackageEvidence: null,
  carrierId: null,
  carrierName: "Synthetic Parcel Carrier",
  trackingNumber: number,
  extraTrackingNumbers: [],
  purpose: "incoming",
  observations: days.map((day) => ({
    sourceEventKey: `scan-${day}`,
    kind: "carrier_possession",
    timeBasis: "stated_event",
    time: { kind: "instant", value: `${day}T19:00:00Z` },
    rawStatus: "Synthetic scan",
    location: null,
    carrierId: null,
    carrierName: "Synthetic Parcel Carrier",
    trackingNumber: number,
  })),
});

describe("targeted derived refresh", () => {
  const ctx = withTestDb();

  const recordShipment = async (number: string, days: string[]) => {
    const { shipmentIds } = await recordShipmentEvidence(
      ctx.db,
      {
        source: {
          kind: "tracking_page",
          url: "https://tracking.example/package",
          externalKey: `synthetic-${number}`,
          capturedAt: "2026-06-06T09:00:00Z",
          content: `Synthetic tracking evidence ${number}`,
        },
        purchaseId: null,
        shipments: [packet(number, days)],
      },
      ctx.actor,
    );
    const [row] = await getDb(ctx.db)
      .select({ id: shipment.id })
      .from(shipment)
      .where(eq(shipment.shortcode, shipmentIds[0]!));
    const observations = await getDb(ctx.db)
      .select({
        id: shipmentObservation.id,
        key: shipmentObservation.sourceEventKey,
      })
      .from(shipmentObservation)
      .where(eq(shipmentObservation.shipmentId, row!.id));
    return {
      id: row!.id,
      observations: new Map(observations.map((entry) => [entry.key, entry.id])),
    };
  };

  /** Drop the published snapshots, so only the refresh under test can write them. */
  const clearSnapshots = async (ids: string[]) => {
    await getDb(ctx.db)
      .delete(shipmentReadSnapshot)
      .where(inArray(shipmentReadSnapshot.entityId, ids));
    await getDb(ctx.db)
      .delete(qualitySnapshot)
      .where(inArray(qualitySnapshot.entityId, ids));
  };

  const summaries = async (ids: string[]) =>
    new Map(
      (
        await getDb(ctx.db)
          .select({
            id: shipmentReadSnapshot.entityId,
            summary: shipmentReadSnapshot.eventSummary,
          })
          .from(shipmentReadSnapshot)
          .where(inArray(shipmentReadSnapshot.entityId, ids))
      ).map((row) => [row.id, row.summary]),
    );

  const qualityIds = async (ids: string[]) =>
    (
      await getDb(ctx.db)
        .select({ id: qualitySnapshot.entityId })
        .from(qualitySnapshot)
        .where(inArray(qualitySnapshot.entityId, ids))
    ).map((row) => row.id);

  it("refreshes only the Shipments an observation write reaches, including its previous Shipment", async () => {
    const first = await recordShipment("SYNTH-PKG-0001", [
      "2026-06-02",
      "2026-06-03",
    ]);
    const second = await recordShipment("SYNTH-PKG-0002", ["2026-06-04"]);
    const ids = [first.id, second.id];
    const movedId = first.observations.get("scan-2026-06-03")!;
    await clearSnapshots(ids);

    const created = await refreshDerivedForWrite(ctx.db, derivedComputes, [
      {
        table: "ShipmentObservation",
        ids: [movedId],
        columns: ["event", "shipmentId", "supersededById"],
        created: true,
      },
    ]);
    expect(created.refreshed).toBeGreaterThan(0);
    for (const target of SHIPMENT_TARGETS)
      expect(created.broad).not.toContain(target);
    expect((await summaries(ids)).get(first.id)).toMatchObject({
      eventCount: 2,
      firstEventDate: "2026-06-02",
      lastEventDate: "2026-06-03",
    });
    expect(await qualityIds(ids)).toEqual([first.id]);

    await getDb(ctx.db)
      .update(shipmentObservation)
      .set({ shipmentId: second.id })
      .where(eq(shipmentObservation.id, movedId));
    await clearSnapshots(ids);

    const moved = await refreshDerivedForWrite(ctx.db, derivedComputes, [
      {
        table: "ShipmentObservation",
        ids: [movedId],
        columns: ["shipmentId"],
        previous: { shipmentId: [first.id] },
      },
    ]);
    for (const target of SHIPMENT_TARGETS)
      expect(moved.broad).not.toContain(target);
    const after = await summaries(ids);
    expect(after.get(first.id)).toMatchObject({
      eventCount: 1,
      lastEventDate: "2026-06-02",
    });
    expect(after.get(second.id)).toMatchObject({
      eventCount: 2,
      firstEventDate: "2026-06-03",
      lastEventDate: "2026-06-04",
    });
    expect((await qualityIds(ids)).sort()).toEqual([...ids].sort());
  });
});
