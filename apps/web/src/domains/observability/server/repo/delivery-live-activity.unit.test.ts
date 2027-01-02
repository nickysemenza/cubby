import { describe, expect, it } from "vite-plus/test";

import { resolveDeliveryEstimate } from "~/domains/shipment/server/repo/delivery-state";
import { normalizeParcelDelivery } from "~/domains/shipment/server/service/parcel/normalize";

import {
  buildDeliveryLiveActivityPlan,
  deliveryThumbnailKey,
  normalizeCarrierCode,
} from "./delivery-live-activity";

const baseArrival = (
  overrides: Partial<
    Parameters<typeof buildDeliveryLiveActivityPlan>[0][number]
  > = {},
) => ({
  shipmentShortcode: "SHIP-0001",
  purchaseShortcode: "PUR-0001",
  vendorName: "Synthetic Seller",
  carrier: "UPS",
  trackingNumber: "1Z999AA10123456784",
  status: "out_for_delivery",
  statusDay: "2026-12-30",
  outForDelivery: true,
  delayed: false,
  mine: true,
  etaDate: "2026-12-30",
  etaFrom: null,
  etaWindow: "10:45 AM – 12:45 PM",
  etaWindowStart: "2026-12-30T18:45:00.000Z",
  etaWindowEnd: "2026-12-30T20:45:00.000Z",
  etaBounds: null,
  latestLocation: "San Francisco, CA",
  delayReason: null,
  deliveredAt: null,
  itemSummary: "Synthetic Granola",
  itemCount: 1,
  items: [],
  receivable: [],
  imageUrl: "https://media.example.invalid/logo.png",
  imageIsBrandMark: true,
  carrierImageUrl: "https://media.example.invalid/ups.png",
  convergence: {
    hasEmail: true,
    hasShop: false,
    hasCharge: true,
    delivered: false,
  },
  ...overrides,
});

describe("delivery live activity projection", () => {
  it("matches Swift FNV-1a 64-bit thumbnail key and carrier normalization", () => {
    expect(
      deliveryThumbnailKey(
        "SHIP-0001",
        "https://media.example.invalid/logo.png",
      ),
    ).toMatch(/^SHIP-0001#[0-9a-f]+$/);
    expect(deliveryThumbnailKey("SHIP-0001", null)).toBeNull();
    expect(normalizeCarrierCode("UPS")).toBe("ups");
    expect(normalizeCarrierCode("USPS")).toBe("usps");
    expect(normalizeCarrierCode("FedEx Ground")).toBe("fedex");
    expect(normalizeCarrierCode("Amazon Logistics")).toBe("amazon");
  });

  it("preserves Parcel same-day start..end windows and resolves UTC instants", () => {
    const normalized = normalizeParcelDelivery(
      {
        carrier_code: "ups",
        description: "Synthetic parcel",
        status_code: 4,
        tracking_number: "1Z999AA10123456784",
        date_expected: "2026-12-30 10:45:00",
        date_expected_end: "2026-12-30 12:45:00",
        events: [
          {
            event: "Out For Delivery Today",
            date: "2026-12-30 09:00",
            location: "San Francisco, CA",
          },
        ],
      },
      {
        externalAccountKey: "parcel:test",
        capturedAt: new Date("2026-12-30T17:00:00Z"),
      },
    );
    const estimate = normalized.packet?.observations.find(
      (obs) => obs.timeBasis === "estimate",
    );
    expect(estimate?.sourceEventKey).toBe(
      "estimate:2026-12-30 10:45:00..2026-12-30 12:45:00",
    );
    expect(estimate?.rawStatus).toContain("between 10:45 AM and 12:45 PM");

    const resolved = resolveDeliveryEstimate("2026-12-30", [
      {
        day: "2026-12-30",
        rawStatus: estimate?.rawStatus ?? null,
        timeKind: estimate?.time.kind ?? null,
        timeValue:
          estimate?.time.kind === "unknown" ? null : estimate?.time.value,
        bounds: null,
        carrier: true,
      },
    ]);
    expect(resolved.window).toBe("10:45 AM – 12:45 PM");
    expect(resolved.windowStart).toBe("2026-12-30T18:45:00.000Z");
    expect(resolved.windowEnd).toBe("2026-12-30T20:45:00.000Z");
  });

  it("formats Crisp Ledger mixed states, delay dates, and anonymized household rows", () => {
    const now = new Date("2026-12-30T20:22:00Z");
    const plan = buildDeliveryLiveActivityPlan(
      [
        baseArrival({
          shipmentShortcode: "SHIP-OUT",
          vendorName: "Synthetic Shop",
          itemSummary: null,
          carrier: "USPS",
          etaWindow: "by 7:50 PM",
          etaWindowStart: null,
          etaWindowEnd: null,
        }),
        baseArrival({
          shipmentShortcode: "SHIP-DEL",
          vendorName: "Synthetic Mart",
          itemSummary: "Synthetic Granola",
          carrier: "UPS",
          status: "delayed",
          outForDelivery: false,
          delayed: true,
          etaDate: "2027-01-04",
          etaWindow: "12:00 PM",
          etaWindowStart: null,
          etaWindowEnd: null,
          delayReason: "Weather delay",
        }),
      ],
      [
        {
          id: "household-1234",
          recipientFirstName: "Alex",
          carrier: "UPS",
          deliveredAt: "2026-12-30T20:12:00.000Z",
          statusDay: "2026-12-30",
        },
      ],
      true,
      now,
    );

    expect(plan.kind).toBe("active");
    if (plan.kind !== "active") return;
    expect(plan.state.outForDeliveryCount).toBe(1);
    expect(plan.state.deliveredCount).toBe(1);
    expect(plan.state.delayedCount).toBe(1);
    expect(plan.state.items.map((item) => item.title)).toEqual([
      "Synthetic Shop",
      "Package for Alex",
      "Synthetic Granola",
    ]);
    expect(plan.state.items[0]?.destination).toBe("cubby://entity/SHIP-OUT");
    expect(plan.state.items[1]).toMatchObject({
      shipmentShortcode: "household-1234",
      statusPill: "12:12 PM",
      statusTone: "delivered",
      anonymized: true,
      thumbnailKey: null,
      destination: "cubby://today",
    });
    expect(plan.state.items[2]).toMatchObject({
      statusPill: "Mon, Jan 4",
      statusTone: "delayed",
      subtitle: "Synthetic Mart · Weather delay",
    });

    // Semantic deduplication excludes updatedAtEpoch.
    const laterPlan = buildDeliveryLiveActivityPlan(
      [
        baseArrival({
          shipmentShortcode: "SHIP-OUT",
          vendorName: "Synthetic Shop",
          itemSummary: null,
          carrier: "USPS",
          etaWindow: "by 7:50 PM",
          etaWindowStart: null,
          etaWindowEnd: null,
        }),
        baseArrival({
          shipmentShortcode: "SHIP-DEL",
          vendorName: "Synthetic Mart",
          itemSummary: "Synthetic Granola",
          carrier: "UPS",
          status: "delayed",
          outForDelivery: false,
          delayed: true,
          etaDate: "2027-01-04",
          etaWindow: "12:00 PM",
          etaWindowStart: null,
          etaWindowEnd: null,
          delayReason: "Weather delay",
        }),
      ],
      [
        {
          id: "household-1234",
          recipientFirstName: "Alex",
          carrier: "UPS",
          deliveredAt: "2026-12-30T20:12:00.000Z",
          statusDay: "2026-12-30",
        },
      ],
      true,
      new Date("2026-12-30T20:29:00Z"),
    );
    expect(laterPlan).toMatchObject({
      kind: "active",
      semanticKey: plan.semanticKey,
    });
  });

  it("never starts an Activity for delivered-only or anonymized-only shipments", () => {
    const now = new Date("2026-12-30T20:22:00Z");
    const deliveredOnly = buildDeliveryLiveActivityPlan(
      [],
      [
        {
          id: "household-9999",
          recipientFirstName: "Alex",
          carrier: "UPS",
          deliveredAt: "2026-12-30T20:12:00.000Z",
          statusDay: "2026-12-30",
        },
      ],
      false,
      now,
    );
    expect(deliveredOnly.kind).toBe("none");

    const ending = buildDeliveryLiveActivityPlan(
      [],
      [
        {
          id: "household-9999",
          recipientFirstName: "Alex",
          carrier: "UPS",
          deliveredAt: "2026-12-30T20:12:00.000Z",
          statusDay: "2026-12-30",
        },
      ],
      true,
      now,
    );
    expect(ending.kind).toBe("endDelivered");
  });

  it("preserves AM/PM on ETA windows across noon/midnight and keeps end meridiem when shared", () => {
    const now = new Date("2026-12-30T17:00:00Z");
    const plan = buildDeliveryLiveActivityPlan(
      [
        baseArrival({
          shipmentShortcode: "SHIP-NOON",
          etaWindow: "10:45 AM – 12:45 PM",
          etaWindowStart: null,
          etaWindowEnd: null,
        }),
        baseArrival({
          shipmentShortcode: "SHIP-SAME",
          etaWindow: "1:00 PM – 3:00 PM",
          etaWindowStart: null,
          etaWindowEnd: null,
        }),
        baseArrival({
          shipmentShortcode: "SHIP-MID",
          etaWindow: "11:00 PM – 1:00 AM",
          etaWindowStart: null,
          etaWindowEnd: null,
        }),
      ],
      [],
      true,
      now,
    );

    expect(plan.kind).toBe("active");
    if (plan.kind !== "active") return;
    const pillByCode = new Map(
      plan.state.items.map((item) => [item.shipmentShortcode, item.statusPill]),
    );
    expect(pillByCode.get("SHIP-NOON")).toBe("10:45 AM–12:45 PM");
    expect(pillByCode.get("SHIP-SAME")).toBe("1:00–3:00 PM");
    expect(pillByCode.get("SHIP-MID")).toBe("11:00 PM–1:00 AM");
  });
});
