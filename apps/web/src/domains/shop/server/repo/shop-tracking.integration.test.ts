import carrierFamilyVectors from "@cubby/schemas/golden-vectors/carrier-family.json";
import { eq, sql } from "drizzle-orm";
import { buildKernelContext } from "tooling/scenarios/context";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { shopTrackingOnlySql } from "~/domains/shipment/server/policy/carrier-notification";
import {
  carrierFamilyName,
  carrierFamilyNameSql,
} from "~/domains/shipment/server/repo/carrier-recognition";
import { updateShipmentObservationsWithIdentity } from "~/domains/shipment/server/repo/shipment-identity-writer";
import { insertFieldsFixture as insert } from "~/server/ai/fields/fields.fixtures";
import { getDb } from "~/server/db/helpers/core";
import {
  shipment,
  shipmentObservation,
  shipmentObservationCapture,
  shipmentSourceCapture,
  shopOrder,
} from "~/server/db/schema";
import { executeEntity } from "~/server/entity-kernel/execute";

import { retainUnresolvedShopOrder } from "../operations/order-intake";
import { startShopSync } from "../operations/sync";
import { mapShopOrder } from "../policy/order";
import type { ShopRecord } from "../policy/read";
import { shopOrderShipments } from "./shop-order-read";

function parcel(suffix: number) {
  return {
    tracking_number: `9400109206094434${String(suffix).padStart(6, "0")}`,
    carrier: "USPS",
    status: "IN_TRANSIT",
  };
}

function carrierEmail(id: string, ...events: ShopRecord[]): ShopRecord {
  return {
    id,
    source: "email",
    seller: { name: "USPS" },
    fulfillment: { events },
  };
}

describe("Shop order tracking evidence filters", () => {
  const ctx = withTestDb();

  async function shopAccount() {
    const member = await insert(ctx.db, "ledgerParty", {
      name: "Synthetic Shop account owner",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const runId = await startShopSync(
      ctx.db,
      ctx.actor,
      member.id,
      "incremental",
    );
    const retain = async (raw: ShopRecord, standalone = false) =>
      retainUnresolvedShopOrder(
        ctx.db,
        ctx.actor,
        member.id,
        runId,
        await mapShopOrder(raw, standalone),
      );

    const context = buildKernelContext(ctx.db, ctx.actor.userId);
    async function expectList(
      trackingEvidence: "has" | "none",
      expected: readonly string[],
      account = member.shortcode,
    ) {
      const result = await executeEntity(context, {
        action: "list",
        entity: "shopOrder",
        filters: { trackingEvidence, ledgerPartyId: [account] },
        pagination: { pageIndex: 0, pageSize: 20 },
        includeCount: true,
      });
      if (result.action !== "list")
        throw new Error("Expected a Shop order list");
      expect(result.items.map((row) => row.id).sort()).toEqual(
        [...expected].sort(),
      );
      expect(result.meta.totalCount).toBe(expected.length);
    }
    return { member, retain, expectList };
  }

  it("lists covered tracking by Shop account and keeps incomplete and merchant evidence in Orders", async () => {
    const { member, retain, expectList } = await shopAccount();
    const other = await insert(ctx.db, "ledgerParty", {
      name: "Synthetic other buyer",
      kind: "member",
    });
    const unresolved = await retain(
      { id: "synthetic-unresolved", ...parcel(1) },
      true,
    );
    const crossMember = await retain(
      carrierEmail("synthetic-cross-member", parcel(2), parcel(3)),
    );
    const sameBuyer = await retain(
      carrierEmail("synthetic-same-buyer", parcel(4)),
    );
    const partial = await retain(
      carrierEmail("synthetic-partial", parcel(5), parcel(6)),
    );
    const item = { id: "synthetic-line", title: "Synthetic item", quantity: 1 };
    const mixed = await retain({
      ...carrierEmail("synthetic-mixed", parcel(7)),
      line_items: [item],
    });
    const nested = await retain(
      carrierEmail("synthetic-nested", { ...parcel(8), line_items: [item] }),
    );
    expect(
      await shopOrderShipments(ctx.db, [mixed.id, nested.id]),
    ).toHaveLength(2);
    const refresh = carrierEmail("synthetic-refresh", parcel(9));
    const refreshed = await retain(refresh);
    const uncovered = await insert(ctx.db, "shopOrder", {
      ledgerPartyId: member.id,
      shopOrderId: "synthetic-uncovered",
      source: "shipment",
      displayName: "Synthetic uncovered parcel",
      rawPayload: parcel(10),
    });
    const otherUncovered = await insert(ctx.db, "shopOrder", {
      ledgerPartyId: other.id,
      shopOrderId: "synthetic-other-uncovered",
      source: "shipment",
      displayName: "Synthetic parcel on the other account",
      rawPayload: parcel(11),
    });

    const vendor = await insert(ctx.db, "vendor", { name: "Synthetic seller" });
    const ownPurchase = await insert(ctx.db, "purchase", {
      vendorId: vendor.id,
      purchaserOverrideId: member.id,
    });
    const otherPurchase = await insert(ctx.db, "purchase", {
      vendorId: vendor.id,
      purchaserOverrideId: other.id,
    });
    const q = getDb(ctx.db);
    for (const [order, purchase, count] of [
      [sameBuyer, ownPurchase, 1],
      [crossMember, otherPurchase, 2],
    ] as const) {
      const parcels = await shopOrderShipments(ctx.db, [order.id]);
      expect(parcels).toHaveLength(count);
      for (const row of parcels) {
        await q
          .update(shipment)
          .set({ purchaseId: purchase.id })
          .where(eq(shipment.shortcode, row.shortcode));
      }
    }
    await q
      .update(shopOrder)
      .set({ linkedPurchaseId: ownPurchase.id })
      .where(eq(shopOrder.id, sameBuyer.id));

    const unassigned = await retain(
      { id: "synthetic-unassigned-parcel", ...parcel(12) },
      true,
    );
    expect(await shopOrderShipments(ctx.db, [unassigned.id])).toHaveLength(1);
    await q
      .update(shopOrder)
      .set({ linkedPurchaseId: ownPurchase.id })
      .where(eq(shopOrder.id, unassigned.id));

    const tracked = [
      unresolved.shortcode,
      crossMember.shortcode,
      sameBuyer.shortcode,
    ];
    const orders = [
      uncovered.shortcode,
      mixed.shortcode,
      nested.shortcode,
      unassigned.shortcode,
    ];
    await expectList("has", [
      ...tracked,
      partial.shortcode,
      refreshed.shortcode,
    ]);
    await expectList("none", orders);
    await expectList("has", [], other.shortcode);
    await expectList("none", [otherUncovered.shortcode], other.shortcode);

    const partiallyCovered = await shopOrderShipments(ctx.db, [partial.id]);
    expect(partiallyCovered).toHaveLength(2);
    await q
      .update(shipment)
      .set({ deletedAt: new Date() })
      .where(eq(shipment.shortcode, partiallyCovered[0]!.shortcode));
    const replay = await retain({ ...refresh, order_number: "SYN-1001" });
    expect(replay.shortcode).toBe(refreshed.shortcode);

    await expectList("has", tracked);
    await expectList("none", [
      ...orders,
      partial.shortcode,
      refreshed.shortcode,
    ]);
  });

  it("keeps uncertain parcel data and printed order numbers in Orders while accepting carrier aliases and absent optional fields", async () => {
    const { retain, expectList } = await shopAccount();
    const uncertainPayloads: ShopRecord[] = [
      {
        ...carrierEmail("synthetic-malformed-event"),
        fulfillment: { events: [parcel(12), "invalid event"] },
      },
      carrierEmail("synthetic-malformed-repeat", parcel(21), {
        ...parcel(21),
        status: {},
      }),
      carrierEmail("synthetic-unnumbered-event", parcel(13), {
        status: "IN_TRANSIT",
      }),
      {
        ...carrierEmail("synthetic-malformed-container"),
        ...parcel(14),
        fulfillment: { events: {} },
      },
      {
        ...carrierEmail("synthetic-order-name", parcel(15)),
        name: "Order #12345",
      },
      {
        ...carrierEmail("synthetic-order-label", parcel(16)),
        label: "Order #67890",
      },
    ];
    const orders = [];
    for (const payload of uncertainPayloads) {
      const row = await retain(payload);
      expect(await shopOrderShipments(ctx.db, [row.id])).toHaveLength(1);
      orders.push(row.shortcode);
    }

    const aliases = [
      {
        seller: "OnTrac",
        event: {
          ...parcel(17),
          tracking_number: "C12345678901234",
          carrier: "OnTrac",
        },
      },
      { seller: "United States Postal Service", event: parcel(18) },
    ];
    const tracking = [];
    for (const { seller, event } of aliases) {
      const row = await retain({
        ...carrierEmail(`synthetic-alias-${event.tracking_number}`, event),
        seller: { name: seller },
      });
      tracking.push(row.shortcode);
    }
    const explicitNulls = await retain({
      ...carrierEmail("synthetic-optional-nulls", parcel(19)),
      order_number: null,
      totals: null,
      line_items: null,
      payment_status: null,
      shopify_order_id: null,
    });
    await expectList("none", orders);
    await expectList("has", [...tracking, explicitNulls.shortcode]);
  });

  it("requires an active observation even when the obsolete observation stays linked through the capture junction", async () => {
    const { retain, expectList } = await shopAccount();
    const original = await retain(
      carrierEmail("synthetic-obsolete", parcel(20)),
    );
    const replacement = await retain(
      carrierEmail("synthetic-replacement", {
        ...parcel(20),
        status: "DELIVERED",
      }),
    );
    const tracking = [original.shortcode, replacement.shortcode];
    await expectList("has", tracking);

    const q = getDb(ctx.db);
    const observations = (orderId: typeof original.id) =>
      q
        .select({
          id: shipmentObservation.id,
          shipmentId: shipmentObservation.shipmentId,
        })
        .from(shipmentSourceCapture)
        .innerJoin(
          shipmentObservationCapture,
          eq(shipmentObservationCapture.captureId, shipmentSourceCapture.id),
        )
        .innerJoin(
          shipmentObservation,
          eq(shipmentObservation.id, shipmentObservationCapture.observationId),
        )
        .where(eq(shipmentSourceCapture.shopOrderId, orderId));
    const [obsolete] = await observations(original.id);
    const [successor] = await observations(replacement.id);
    if (!obsolete || !successor)
      throw new Error("Expected both capture junctions");
    expect(obsolete.shipmentId).toBe(successor.shipmentId);
    await updateShipmentObservationsWithIdentity(
      ctx.db,
      eq(shipmentObservation.id, obsolete.id),
      { supersededById: successor.id },
    );

    await expectList("has", [replacement.shortcode]);
    await expectList("none", [original.shortcode]);
  });

  it("agrees with carrierFamilyName on every shared vector and classifies service-tier sellers without retail counters", async () => {
    const q = getDb(ctx.db);
    for (const { input, family } of carrierFamilyVectors.vectors) {
      const { rows } = await q.execute<{ family: string | null }>(
        sql`SELECT ${carrierFamilyNameSql(sql`${input}::text`)} AS family`,
      );
      expect({ input, sql: rows[0]?.family ?? null }).toEqual({
        input,
        sql: family,
      });
      expect({ input, ts: carrierFamilyName(input) }).toEqual({
        input,
        ts: family,
      });
    }
    const nullResult = await q.execute<{ family: string | null }>(
      sql`SELECT ${carrierFamilyNameSql(sql`NULL::text`)} AS family`,
    );
    expect(nullResult.rows[0]?.family ?? null).toBeNull();

    const { retain, expectList } = await shopAccount();
    const serviceTiers = [
      {
        seller: "UPS Ground",
        event: {
          tracking_number: "1Z999AA10123456784",
          carrier: "UPS Ground",
          status: "IN_TRANSIT",
        },
      },
      {
        seller: "FedEx Express",
        event: {
          tracking_number: "774890123456",
          carrier: "FedEx Express",
          status: "IN_TRANSIT",
        },
      },
      {
        seller: "USPS Priority Mail",
        event: { ...parcel(31), carrier: "USPS Priority Mail" },
      },
    ];
    const retailCounters = [
      { seller: "FedEx Office", event: parcel(32) },
      { seller: "The UPS Store", event: parcel(33) },
    ];
    const recognized: { id: string; shortcode: string }[] = [];
    for (const { seller, event } of serviceTiers) {
      const row = await retain({
        ...carrierEmail(`synthetic-tier-${event.tracking_number}`, event),
        seller: { name: seller },
      });
      recognized.push(row);
    }
    const excluded: { id: string; shortcode: string }[] = [];
    for (const { seller, event } of retailCounters) {
      const row = await retain({
        ...carrierEmail(`synthetic-retail-${event.tracking_number}`, event),
        seller: { name: seller },
      });
      excluded.push(row);
    }

    await expectList(
      "has",
      recognized.map((row) => row.shortcode),
    );
    await expectList(
      "none",
      excluded.map((row) => row.shortcode),
    );

    const trackingOnlyRows = await q
      .select({
        shortcode: shopOrder.shortcode,
        trackingOnly: shopTrackingOnlySql(sql`"ShopOrder"`),
      })
      .from(shopOrder);
    const byCode = new Map(
      trackingOnlyRows.map((row) => [row.shortcode, row.trackingOnly]),
    );
    for (const row of recognized) expect(byCode.get(row.shortcode)).toBe(true);
    for (const row of excluded) expect(byCode.get(row.shortcode)).toBe(false);
  });

  it("includes shipments linked solely via ShipmentObservation.sourceCaptureId in shopOrderShipments", async () => {
    const { retain } = await shopAccount();
    const order = await retain({
      id: "synthetic-direct-capture-link",
      source: "email",
      seller: { name: "Synthetic Direct Shop" },
      fulfillment: { events: [parcel(99)] },
    });

    const q = getDb(ctx.db);
    const captures = await q
      .select({ id: shipmentSourceCapture.id })
      .from(shipmentSourceCapture)
      .where(eq(shipmentSourceCapture.shopOrderId, order.id));
    expect(captures.length).toBeGreaterThan(0);

    for (const cap of captures) {
      await q
        .delete(shipmentObservationCapture)
        .where(eq(shipmentObservationCapture.captureId, cap.id));
    }

    const linked = await shopOrderShipments(ctx.db, [order.id]);
    expect(linked).toHaveLength(1);
    expect(linked[0]?.shopOrderId).toBe(order.id);
  });
});
