import { eq } from "drizzle-orm";
import { buildKernelContext } from "tooling/scenarios/context";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { insertFieldsFixture as insert } from "~/server/ai/fields/fields.fixtures";
import { getDb } from "~/server/db/helpers/core";
import { shipment, shopOrder } from "~/server/db/schema";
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

  it("lists covered tracking by Shop account and keeps incomplete and merchant evidence in Orders", async () => {
    const member = await insert(ctx.db, "ledgerParty", {
      name: "Synthetic Shop account owner",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const other = await insert(ctx.db, "ledgerParty", {
      name: "Synthetic other buyer",
      kind: "member",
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

    const tracked = [
      unresolved.shortcode,
      crossMember.shortcode,
      sameBuyer.shortcode,
    ];
    const orders = [uncovered.shortcode, mixed.shortcode, nested.shortcode];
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
});
