import {
  parseShortcodeFor,
  type ShortcodeFor,
  type VendorId,
} from "@cubby/schemas/identifiers";
import { eq, sql } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  deletePurchases,
  mergePurchases,
} from "~/domains/purchase/server/repo/purchase";
import {
  editShipmentReferences,
  recordShipmentEvidence,
} from "~/domains/shipment/server/repo/evidence";
import { lockShipmentWrites } from "~/domains/shipment/server/repo/shipment-identity-writer";
import { updateShipmentWhere } from "~/domains/shipment/server/repo/shipment-mutations";
import { hydrateAmazonParcelShipment } from "~/domains/shipment/server/repo/tracking-registrations";
import { getDb, withTransactionDatabase } from "~/server/db/helpers/core";
import { withMoneyLock } from "~/server/db/money-lock";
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
      handoff?: string;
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
            extraTrackingNumbers: input.handoff
              ? [
                  {
                    carrierId: null,
                    carrierName: null,
                    trackingNumber: input.handoff,
                  },
                ]
              : [],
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
  const lockWaiters = (count: number) =>
    vi.waitFor(async () => {
      const waiting = await getDb(ctx.db).execute(
        sql`SELECT 1 FROM pg_locks l JOIN pg_stat_activity a USING (pid)
          WHERE l.locktype = 'advisory' AND NOT l.granted
            AND a.datname = current_database()`,
        "objects",
      );
      expect(waiting).toHaveLength(count);
    });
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

  it("links an Amazon parcel to the Purchase its order is merged into meanwhile", async () => {
    const vendorId = (await seller()).id;
    const bought = await order(vendorId, "111-0000000-0000001");
    const kept = await order(vendorId, null);
    await observe(1);
    const { id } = await parcel();
    // Nothing to fill in, so the link is the only write that could wait.
    await updateShipmentWhere(
      ctx.db,
      { orderId: "111-0000000-0000001" },
      eq(shipment.id, id),
    );
    const { hydrated } = await withMoneyLock(ctx.db, async (tx) => {
      const linking = hydrateAmazonParcelShipment(ctx.db, {
        shipmentId: id,
        orderId: "111-0000000-0000001",
        description: null,
      });
      await lockWaiters(1);
      await mergePurchases(
        tx,
        { keepId: kept.code, mergeIds: [bought.code] },
        ctx.actor,
      );
      return { hydrated: linking };
    });
    await hydrated;
    expect((await parcel()).purchaseId).toBe(kept.id);
  });

  it("waits for another Shipment write without delaying a money write", async () => {
    let recorded: Promise<unknown> | undefined;
    await withTransactionDatabase(ctx.db, async (tx) => {
      await lockShipmentWrites(tx);
      recorded = observe(1);
      // Long enough for several refused attempts, each of which lets go of money.
      await new Promise((resolve) => setTimeout(resolve, 300));
      await withMoneyLock(ctx.db, async () => undefined);
      expect(await getDb(ctx.db).select().from(shipment)).toHaveLength(0);
    });
    await recorded;
    await parcel();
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

  it("keeps a handoff number open to evidence until a member removes it", async () => {
    const handoff = "HANDOFF-456";
    const carrier = await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic carrier",
    });
    await observe(1);
    const shipmentId = parseShortcodeFor(
      "shipment",
      (await parcel()).shortcode,
    );
    await editShipmentReferences(
      ctx.db,
      [
        {
          shipmentId,
          carrierId: parseShortcodeFor("vendor", carrier.shortcode),
        },
      ],
      ctx.actor,
    );
    await observe(2, { handoff });
    expect(await parcel()).toMatchObject({
      carrierId: carrier.id,
      extraTrackingNumbers: [{ trackingNumber: handoff }],
    });

    await editShipmentReferences(
      ctx.db,
      [
        {
          shipmentId,
          extraTrackingNumbers: [
            {
              op: "remove",
              key: { carrierId: null, trackingNumber: handoff },
            },
          ],
        },
      ],
      ctx.actor,
    );
    await observe(3, { handoff });
    expect((await parcel()).extraTrackingNumbers).toEqual([]);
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
