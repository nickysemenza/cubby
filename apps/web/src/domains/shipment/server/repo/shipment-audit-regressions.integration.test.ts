import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import type { ShipmentEvidence } from "@cubby/schemas/shipment-evidence";
import { eq } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it, vi } from "vite-plus/test";

import { retainUnresolvedShopOrder } from "~/domains/shop/server/operations/order-intake";
import { startShopSync } from "~/domains/shop/server/operations/sync";
import { mapShopOrder } from "~/domains/shop/server/policy/order";
import { getDb } from "~/server/db/helpers/core";
import { purchase, shipment, shopOrder } from "~/server/db/schema";
import { insertWithShortcode } from "~/server/generic/shortcode/repo/shortcode-utils";

import {
  loadCalendarShipmentDates,
  loadShipmentDeliveryStates,
  loadShopOrderEffectiveDeliveryStatuses,
} from "./delivery-state";
import { reassignShipmentEvidence, recordShipmentEvidence } from "./evidence";
import { readShipmentTimeline } from "./timeline";

const packet = (
  number: string,
  observation?: Partial<ShipmentEvidence["observations"][number]>,
): ShipmentEvidence => ({
  shipmentId: null,
  sourceShipmentKey: number,
  distinctPackageEvidence: null,
  carrierId: null,
  carrierName: "Synthetic Carrier",
  trackingNumber: number,
  extraTrackingNumbers: [],
  purpose: "incoming",
  observations: [
    {
      sourceEventKey: `scan-${number}`,
      kind: "delivered",
      timeBasis: "stated_event",
      time: { kind: "instant", value: "2026-06-15T12:00:00Z" },
      rawStatus: "Delivered",
      location: null,
      carrierId: null,
      carrierName: "Synthetic Carrier",
      trackingNumber: number,
      ...observation,
    },
  ],
});

describe("Shipment audit regressions", () => {
  const ctx = withTestDb();

  it("converts zoned local timestamps into household timezone in delivery-state queries", async () => {
    // 2026-06-15 01:30 EDT (-04:00) is 2026-06-14 22:30 PDT (America/Los_Angeles).
    const recorded = await recordShipmentEvidence(
      ctx.db,
      {
        source: {
          kind: "tracking_page",
          url: "https://tracking.example/zoned",
          externalKey: "zoned-local",
          capturedAt: "2026-06-15T06:00:00Z",
          content: "Synthetic zoned delivery scan",
        },
        purchaseId: null,
        shipments: [
          packet("EXAMPLE-ZONED", {
            time: {
              kind: "local",
              value: "2026-06-15T01:30:00",
              timezone: "America/New_York",
            },
          }),
        ],
      },
      ctx.actor,
    );

    const [calendarRow] = await loadCalendarShipmentDates(
      ctx.db,
      "2026-06-14",
      "2026-06-15",
    );
    expect(calendarRow).toMatchObject({
      shortcode: recorded.shipmentIds[0],
      stage: "delivered",
      date: "2026-06-14",
    });

    const states = await loadShipmentDeliveryStates(ctx.db, [calendarRow!.id]);
    expect(states.get(calendarRow!.id)).toMatchObject({
      status: "delivered",
      lastEventDay: "2026-06-14",
    });
  });

  it("omits soft-deleted ShopOrders from loadShopOrderEffectiveDeliveryStatuses", async () => {
    const party = await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Synthetic Member",
      kind: "member",
    });
    const runId = await startShopSync(
      ctx.db,
      ctx.actor,
      party.id,
      "incremental",
    );
    const order = await retainUnresolvedShopOrder(
      ctx.db,
      ctx.actor,
      party.id,
      runId,
      await mapShopOrder(
        {
          id: "synthetic-deleted-order",
          source: "email",
          seller: { name: "Synthetic Shop" },
          fulfillment: {
            events: [
              {
                tracking_number: "9400109206094434000101",
                carrier: "USPS",
                status: "DELIVERED",
                updated_at: "2026-06-15T12:00:00Z",
              },
            ],
          },
        },
        false,
      ),
    );

    const beforeDelete = await loadShopOrderEffectiveDeliveryStatuses(ctx.db, [
      order.id,
    ]);
    expect(beforeDelete.get(order.id)).toBe("delivered");

    await getDb(ctx.db)
      .update(shopOrder)
      .set({ deletedAt: new Date("2026-06-16T00:00:00Z") })
      .where(eq(shopOrder.id, order.id));

    const afterDelete = await loadShopOrderEffectiveDeliveryStatuses(ctx.db, [
      order.id,
    ]);
    expect(afterDelete.get(order.id)).toBeNull();
  });

  it("enforces ShopOrder ownership when reassigning shop_order shipment evidence", async () => {
    const memberA = await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Synthetic Member A",
      kind: "member",
    });
    const memberB = await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Synthetic Member B",
      kind: "member",
    });
    const seller = await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic Merchant",
    });
    const runIdA = await startShopSync(
      ctx.db,
      ctx.actor,
      memberA.id,
      "incremental",
    );
    await retainUnresolvedShopOrder(
      ctx.db,
      ctx.actor,
      memberA.id,
      runIdA,
      await mapShopOrder(
        {
          id: "synthetic-owner-a",
          source: "email",
          seller: { name: "Synthetic Merchant" },
          fulfillment: {
            events: [
              {
                tracking_number: "9400109206094434000102",
                carrier: "USPS",
                status: "IN_TRANSIT",
                updated_at: "2026-06-15T12:00:00Z",
              },
            ],
          },
        },
        false,
      ),
    );
    const [sourceShipment] = await getDb(ctx.db)
      .select({ shortcode: shipment.shortcode })
      .from(shipment)
      .where(eq(shipment.trackingNumber, "9400109206094434000102"));
    if (!sourceShipment) throw new Error("Missing Shop-created shipment");

    const purchaseB = await insertWithShortcode(ctx.db, "purchase", {
      vendorId: seller.id,
      date: "2026-06-10",
      purchaserOverrideId: memberB.id,
    });
    const target = await recordShipmentEvidence(
      ctx.db,
      {
        source: {
          kind: "tracking_page",
          url: "https://tracking.example/member-b",
          externalKey: "member-b-target",
          capturedAt: "2026-06-15T12:00:00Z",
          content: "Synthetic target shipment",
        },
        purchaseId: parseShortcodeFor("purchase", purchaseB.shortcode),
        shipments: [packet("EXAMPLE-OWNER-B")],
      },
      ctx.actor,
    );

    const timeline = await readShipmentTimeline(
      ctx.db,
      sourceShipment.shortcode,
    );
    const sourcePackageId = timeline.observations[0]?.sourcePackageId;
    if (!sourcePackageId) throw new Error("Missing sourcePackageId");

    await expect(
      reassignShipmentEvidence(
        ctx.db,
        {
          sourcePackageId,
          targetShipmentId: target.shipmentIds[0],
        },
        ctx.actor,
      ),
    ).rejects.toThrow(/owner|member|purchase|belong/i);
  });

  it("ignores soft-deleted Purchase date in readShipmentTimeline milestones", async () => {
    const seller = await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic Timeline Shop",
    });
    const order = await insertWithShortcode(ctx.db, "purchase", {
      vendorId: seller.id,
      date: "2026-06-10",
    });
    const recorded = await recordShipmentEvidence(
      ctx.db,
      {
        source: {
          kind: "tracking_page",
          url: "https://tracking.example/timeline",
          externalKey: "deleted-purchase-timeline",
          capturedAt: "2026-06-15T12:00:00Z",
          content: "Synthetic timeline shipment",
        },
        purchaseId: parseShortcodeFor("purchase", order.shortcode),
        shipments: [
          packet("EXAMPLE-TIMELINE", {
            kind: "delivered",
            time: { kind: "instant", value: "2026-06-15T12:00:00Z" },
          }),
        ],
      },
      ctx.actor,
    );

    await getDb(ctx.db)
      .update(purchase)
      .set({ deletedAt: new Date("2026-06-16T00:00:00Z") })
      .where(eq(purchase.id, order.id));

    const queries: string[] = [];
    const rawDb = getDb(ctx.db);
    const originalSelect = rawDb.select.bind(rawDb);
    const spy = vi.spyOn(rawDb, "select").mockImplementation((...args) => {
      const builder = originalSelect(...args);
      const fromFn = builder.from.bind(builder);
      builder.from = ((...fromArgs: Parameters<typeof builder.from>) => {
        const query = fromFn(...fromArgs);
        if (fromArgs[0] === purchase) {
          const whereFn = query.where.bind(query);
          query.where = (...whereArgs) => {
            const limited = whereFn(...whereArgs);
            const limitFn = limited.limit.bind(limited);
            limited.limit = ((n: number) => {
              const finalQuery = limitFn(n);
              queries.push(finalQuery.toSQL().sql);
              return finalQuery;
            }) as typeof limited.limit;
            return limited;
          };
        }
        return query;
      }) as typeof builder.from;
      return builder;
    });
    try {
      const afterDelete = await readShipmentTimeline(
        ctx.db,
        recorded.shipmentIds[0]!,
      );
      expect(afterDelete.milestones.totalWaitHours).toBeNull();
      expect(afterDelete.milestones.fulfillmentHours).toBeNull();
      expect(queries).toHaveLength(1);
      expect(queries[0]).toContain('"Purchase"."deletedAt" is null');
    } finally {
      spy.mockRestore();
    }
  });
});
