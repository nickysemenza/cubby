import {
  parseShortcodeFor,
  type ShortcodeFor,
  type VendorId,
} from "@cubby/schemas/identifiers";
import { eq } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import {
  deletePurchases,
  mergePurchases,
} from "~/domains/purchase/server/repo/purchase";
import { recordShipmentEvidence } from "~/domains/shipment/server/repo/evidence";
import { updateShipmentWhere } from "~/domains/shipment/server/repo/shipment-mutations";
import { getDb } from "~/server/db/helpers/core";
import { decision, shipment } from "~/server/db/schema";
import { insertWithShortcode } from "~/server/generic/shortcode/repo/shortcode-utils";

const NUMBER = "SYNTHETIC-123";

/**
 * The Shipment row is the only record of what evidence found and members
 * chose, so later evidence for the parcel must neither restore a link that was
 * removed or merged away nor overwrite a member's choice.
 */
describe("later evidence for a Shipment that changed", () => {
  const ctx = withTestDb();

  const observe = (
    day: number,
    input: {
      purchaseId?: ShortcodeFor<"purchase"> | null;
      purpose?: "incoming" | "return";
    } = {},
  ) =>
    recordShipmentEvidence(
      ctx.db,
      {
        source: {
          kind: "tracking_page",
          url: "https://tracking.example/parcel",
          externalKey: `scan-${day}`,
          capturedAt: "2026-06-20T09:00:00Z",
          content: `Synthetic scan ${day}`,
        },
        purchaseId: input.purchaseId ?? null,
        shipments: [
          {
            shipmentId: null,
            sourceShipmentKey: NUMBER,
            distinctPackageEvidence: null,
            carrierId: null,
            carrierName: null,
            trackingNumber: NUMBER,
            extraTrackingNumbers: [],
            purpose: input.purpose ?? "incoming",
            observations: [
              {
                sourceEventKey: `scan-${day}`,
                kind: "in_transit",
                timeBasis: "stated_event",
                time: { kind: "date", value: `2026-06-0${day}` },
                rawStatus: "Synthetic transit",
                location: null,
                carrierId: null,
                carrierName: null,
                trackingNumber: NUMBER,
              },
            ],
          },
        ],
      },
      ctx.actor,
    );
  const seller = () =>
    insertWithShortcode(ctx.db, "vendor", { name: "Synthetic seller" });
  const order = async (vendorId: VendorId, orderId: string | null) => {
    const row = await insertWithShortcode(ctx.db, "purchase", {
      vendorId,
      orderId,
      date: "2026-06-01",
    });
    return { ...row, code: parseShortcodeFor("purchase", row.shortcode) };
  };
  const parcel = async () => {
    const rows = await getDb(ctx.db).select().from(shipment);
    expect(rows).toHaveLength(1);
    return rows[0]!;
  };

  it("does not restore a link to a removed Purchase", async () => {
    const bought = await order((await seller()).id, "SYNTH-1");
    await observe(1, { purchaseId: bought.code });
    expect((await parcel()).purchaseId).toBe(bought.id);
    await deletePurchases(ctx.db, [bought.code], ctx.actor);
    await observe(2);
    expect((await parcel()).purchaseId).toBeNull();
  });

  it("stays on the Purchase its old one was merged into", async () => {
    const vendorId = (await seller()).id;
    const bought = await order(vendorId, null);
    const kept = await order(vendorId, "SYNTH-2");
    await observe(1, { purchaseId: bought.code });
    await mergePurchases(
      ctx.db,
      { keepId: kept.code, mergeIds: [bought.code] },
      ctx.actor,
    );
    await observe(2);
    expect((await parcel()).purchaseId).toBe(kept.id);
    await expect(observe(3, { purchaseId: bought.code })).rejects.toThrow(
      "merged into",
    );
    expect((await parcel()).purchaseId).toBe(kept.id);
  });

  it("keeps what a member set or cleared until they release it", async () => {
    const chosen = await order((await seller()).id, "SYNTH-1");
    await observe(1);
    const { id } = await parcel();
    await updateShipmentWhere(
      ctx.db,
      { name: "Member's name", purpose: "return", purchaseId: chosen.id },
      eq(shipment.id, id),
      ctx.actor,
    );
    await observe(2);
    expect(await parcel()).toMatchObject({
      name: "Member's name",
      purpose: "return",
      purchaseId: chosen.id,
    });
    const rename = (name: string) =>
      updateShipmentWhere(ctx.db, { name }, eq(shipment.id, id));
    await rename("Source name");
    expect((await parcel()).name).toBe("Member's name");

    await updateShipmentWhere(
      ctx.db,
      { purchaseId: null },
      eq(shipment.id, id),
      ctx.actor,
    );
    await updateShipmentWhere(
      ctx.db,
      { purchaseId: chosen.id },
      eq(shipment.id, id),
    );
    await observe(3);
    expect((await parcel()).purchaseId).toBeNull();

    await getDb(ctx.db)
      .insert(decision)
      .values({
        channel: "assignment",
        kind: "release",
        subject: `shipment:${id}`,
        slot: "name",
        field: "name",
        actorKind: "member",
        actorId: ctx.actor.userId,
        at: new Date(Date.now() + 60_000),
      });
    expect((await parcel()).name).toBe("Member's name");
    await rename("Source name");
    expect((await parcel()).name).toBe("Source name");
  });

  it("refuses evidence for a Shipment a member rejected", async () => {
    await observe(1);
    const { id, updatedAt } = await parcel();
    await getDb(ctx.db)
      .insert(decision)
      .values({
        channel: "rejection",
        kind: "reject",
        subject: `shipment:${id}`,
        slot: "",
        actorKind: "member",
        actorId: ctx.actor.userId,
      });
    await expect(observe(2)).rejects.toThrow("Shipment was rejected");
    expect((await parcel()).updatedAt).toEqual(updatedAt);
  });
});
