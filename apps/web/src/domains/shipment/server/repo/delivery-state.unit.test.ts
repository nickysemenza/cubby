import { describe, expect, it } from "vite-plus/test";

import type { DrizzleTransaction } from "~/server/db";

import {
  chooseOrderShipment,
  deriveEffectiveDeliveryStatus,
  deriveShipmentDeliveryState,
  resolveDeliveryEstimate,
  resolveOrderShipmentTargetsFromStates,
} from "./delivery-state";
import { datedDeliveryEstimate } from "./estimate";

const row = (
  overrides: Partial<Parameters<typeof deriveShipmentDeliveryState>[0]>,
) => ({
  id: "00000000-0000-4000-8000-000000000001",
  shortcode: "SHIP-TEST",
  purchaseId: null,
  trackingNumber: null,
  createdDay: "2026-11-01",
  latestKind: "in_transit",
  lastEventDay: "2026-11-02",
  etaDay: null,
  delivered: false,
  closed: false,
  ...overrides,
});

describe("deriveShipmentDeliveryState", () => {
  it("marks a parcel with no scan for over 30 days stale", () => {
    expect(deriveShipmentDeliveryState(row({}), "2026-12-09").lifecycle).toBe(
      "stale",
    );
    expect(deriveShipmentDeliveryState(row({}), "2026-11-20")).toMatchObject({
      status: "in_transit",
      lifecycle: "active",
    });
  });

  it("keeps a parcel with a recently elapsed ETA active", () => {
    expect(
      deriveShipmentDeliveryState(row({ etaDay: "2026-12-05" }), "2026-12-09")
        .lifecycle,
    ).toBe("active");
  });

  it("closes delivered and cancelled parcels", () => {
    expect(
      deriveShipmentDeliveryState(row({ delivered: true }), "2027-06-01"),
    ).toMatchObject({
      status: "delivered",
      lifecycle: "closed",
      etaWindow: null,
    });
    expect(
      deriveShipmentDeliveryState(row({ closed: true }), "2026-11-20"),
    ).toMatchObject({ status: null, lifecycle: "closed", etaWindow: null });
  });
});

describe("resolveDeliveryEstimate window", () => {
  it("keeps an SMS delivery range even when a newer carrier poll has only one clock time", () => {
    expect(
      resolveDeliveryEstimate("2026-12-11", [
        {
          day: "2026-12-11",
          rawStatus: "Expected delivery 2026-12-11 14:45:00",
          timeKind: "local",
          timeValue: "2026-12-11T14:45:00",
        },
        {
          day: "2026-12-11",
          rawStatus:
            "UPS: 1Z999AA10123456784 delivering tomorrow 10:45 AM - 2:45 PM.",
          timeKind: "local",
          timeValue: "2026-12-11T10:45",
        },
      ]).window,
    ).toBe("10:45 AM – 2:45 PM");
  });

  it("extracts between/and ranges, deadline wording, and local clock fallbacks", () => {
    expect(
      resolveDeliveryEstimate("2026-12-12", [
        {
          day: "2026-12-12",
          rawStatus:
            "Expect your SYNTHETIC CO package on 12/12/2026 between 2:00 PM and 6:00 PM.",
          timeKind: "local",
          timeValue: "2026-12-12T14:00",
        },
      ]).window,
    ).toBe("2:00 PM – 6:00 PM");
    expect(
      resolveDeliveryEstimate("2026-12-12", [
        {
          day: "2026-12-12",
          rawStatus: "Scheduled delivery by 8:00 PM",
          timeKind: "local",
          timeValue: "2026-12-12T20:00",
        },
      ]).window,
    ).toBe("by 8:00 PM");
    expect(
      resolveDeliveryEstimate("2026-12-12", [
        {
          day: "2026-12-12",
          rawStatus: "Expected delivery 2026-12-12 14:45:00",
          timeKind: "local",
          timeValue: "2026-12-12T14:45:00",
        },
      ]).window,
    ).toBe("2:45 PM");
    expect(
      resolveDeliveryEstimate("2026-12-12", [
        {
          day: "2026-12-12",
          rawStatus: "Expected delivery",
          timeKind: "local",
          timeValue: "2026-12-12T23:59:00",
        },
      ]).window,
    ).toBeNull();
  });
});

describe("delivery estimate revisions", () => {
  const day = "2026-12-12";

  it("uses the newest carrier window instead of a merchant window for the same day", () => {
    expect(
      resolveDeliveryEstimate(day, [
        { day, rawStatus: "Expected between 2 PM and 4 PM", carrier: false },
        { day, rawStatus: "Revised delivery by 8 PM", carrier: true },
        { day, rawStatus: "Expected between 9 AM and 12 PM", carrier: true },
      ]).window,
    ).toBe("by 8:00 PM");
  });

  it("lets a newer explicit deadline replace an older range even after a placeholder poll", () => {
    expect(
      resolveDeliveryEstimate(day, [
        { day, timeKind: "local", timeValue: `${day}T00:00:00` },
        { day, rawStatus: "Revised delivery by 8 PM" },
        { day, rawStatus: "Expected between 2 PM and 4 PM" },
      ]).window,
    ).toBe("by 8:00 PM");
  });

  it("keeps both date bounds with the old occurrence key", () => {
    const forecast = datedDeliveryEstimate("2026-12-10", day);
    expect(forecast).toMatchObject({
      sourceEventKey: `estimate:${day}`,
      time: { kind: "date", value: day },
      estimateBounds: { from: "2026-12-10", until: day },
    });
    expect(
      resolveDeliveryEstimate(day, [
        { day },
        { day, bounds: forecast?.estimateBounds },
      ]),
    ).toEqual({
      bounds: { from: "2026-12-10", until: day },
      window: "Dec 10 – Dec 12",
      windowStart: null,
      windowEnd: null,
    });
  });

  it("preserves date-only deadlines and keeps an elapsed ETA in transit", () => {
    const forecast = datedDeliveryEstimate(null, day);
    expect(
      deriveShipmentDeliveryState(
        row({
          etaDay: day,
          etaCandidates: [{ day, bounds: forecast?.estimateBounds }],
        }),
        "2026-12-13",
      ),
    ).toMatchObject({
      status: "in_transit",
      etaBounds: { from: null, until: day },
      etaWindow: "By Dec 12",
    });
  });
});

describe("deriveEffectiveDeliveryStatus", () => {
  const active = (status: "in_transit" | "exception" | "pending") =>
    ({ status, lifecycle: "active" }) as const;
  const delivered = { status: "delivered", lifecycle: "closed" } as const;
  const stale = { status: "in_transit", lifecycle: "stale" } as const;

  it("reports delivered only when every counted parcel arrived", () => {
    expect(deriveEffectiveDeliveryStatus([delivered, delivered])).toBe(
      "delivered",
    );
    expect(
      deriveEffectiveDeliveryStatus([delivered, active("in_transit")]),
    ).toBe("delivered_partially");
  });

  it("ignores stale parcels", () => {
    expect(deriveEffectiveDeliveryStatus([delivered, stale])).toBe("delivered");
    expect(deriveEffectiveDeliveryStatus([stale])).toBeNull();
  });

  it("surfaces the most urgent open status", () => {
    expect(
      deriveEffectiveDeliveryStatus([active("pending"), active("exception")]),
    ).toBe("exception");
    expect(deriveEffectiveDeliveryStatus([])).toBeNull();
  });
});

describe("chooseOrderShipment", () => {
  const open = (id: string) =>
    deriveShipmentDeliveryState(
      row({
        id,
        shortcode: `SHIP-${id.slice(-1)}`,
        lastEventDay: "2026-12-01",
      }),
      "2026-12-09",
    );
  const box1 = open("00000000-0000-4000-8000-000000000001");
  const box2 = open("00000000-0000-4000-8000-000000000002");

  it("applies a sole open box when nothing else is left to ship", () => {
    expect(
      chooseOrderShipment({
        open: [box1],
        named: new Set(),
        unshippedRemain: false,
      }),
    ).toMatchObject({ kind: "unique", basis: "sole_open" });
  });

  it("holds a sole open box while the order still has unshipped items", () => {
    expect(
      chooseOrderShipment({
        open: [box1],
        named: new Set(),
        unshippedRemain: true,
      }),
    ).toEqual({
      kind: "ambiguous",
      candidates: ["SHIP-1"],
      reason: "partial_order",
    });
  });

  it("lets an item name pick a box even on a partial order", () => {
    expect(
      chooseOrderShipment({
        open: [box1, box2],
        named: new Set([box2.id]),
        unshippedRemain: true,
      }),
    ).toMatchObject({ kind: "unique", basis: "items", shipment: box2 });
  });

  it("never guesses among several open boxes", () => {
    expect(
      chooseOrderShipment({
        open: [box1, box2],
        named: new Set(),
        unshippedRemain: false,
      }),
    ).toEqual({
      kind: "ambiguous",
      candidates: ["SHIP-1", "SHIP-2"],
      reason: "several_open",
    });
    expect(
      chooseOrderShipment({
        open: [],
        named: new Set(),
        unshippedRemain: false,
      }),
    ).toEqual({ kind: "none" });
  });
});

describe("resolveOrderShipmentTargetsFromStates", () => {
  it("preserves partial-order purchase lookup when reached shipment IDs are uppercase", async () => {
    const shipmentId = "00000000-0000-4000-8000-00000000abcd";
    const purchaseId = "00000000-0000-4000-8000-00000000ef01";
    const state = deriveShipmentDeliveryState(
      row({
        id: shipmentId,
        shortcode: "SHIP-UPPER",
        purchaseId,
        lastEventDay: "2026-12-01",
      }),
      "2026-12-09",
    );
    const states = new Map([[shipmentId, state]]);
    const observedPurchaseParams: string[] = [];
    const fakeTx = {
      rollback: () => {
        throw new Error("rollback not expected");
      },
      execute: async (query: { queryChunks?: unknown[] }) => {
        const chunks = JSON.stringify(query);
        observedPurchaseParams.push(chunks);
        // Simulate uncovered items only when the shipment's purchaseId is passed in.
        return [{ partial: false, uncovered: chunks.includes(purchaseId) }];
      },
    } as unknown as DrizzleTransaction;

    const lowerResult = await resolveOrderShipmentTargetsFromStates(
      fakeTx,
      {},
      { shipmentIds: [shipmentId], shopOrderIds: [] },
      states,
    );
    const upperResult = await resolveOrderShipmentTargetsFromStates(
      fakeTx,
      {},
      { shipmentIds: [shipmentId.toUpperCase()], shopOrderIds: [] },
      states,
    );

    expect(lowerResult).toEqual({
      kind: "ambiguous",
      candidates: ["SHIP-UPPER"],
      reason: "partial_order",
    });
    expect(upperResult).toEqual(lowerResult);
    expect(observedPurchaseParams).toHaveLength(2);
  });
});
