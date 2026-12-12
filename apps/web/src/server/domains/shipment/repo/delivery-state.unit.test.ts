import { describe, expect, it } from "vite-plus/test";

import {
  chooseOrderShipment,
  deriveEffectiveDeliveryStatus,
  deriveShipmentDeliveryState,
  resolveEtaWindow,
} from "./delivery-state";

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

  it("keeps a parcel with a future ETA active", () => {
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

describe("resolveEtaWindow", () => {
  it("keeps an SMS delivery range even when a newer carrier poll has only one clock time", () => {
    expect(
      resolveEtaWindow("2026-12-11", [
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
      ]),
    ).toBe("10:45 AM – 2:45 PM");
  });

  it("extracts between/and ranges, deadline wording, and local clock fallbacks", () => {
    expect(
      resolveEtaWindow("2026-12-12", [
        {
          day: "2026-12-12",
          rawStatus:
            "Expect your SYNTHETIC CO package on 12/12/2026 between 2:00 PM and 6:00 PM.",
          timeKind: "local",
          timeValue: "2026-12-12T14:00",
        },
      ]),
    ).toBe("2:00 PM – 6:00 PM");
    expect(
      resolveEtaWindow("2026-12-12", [
        {
          day: "2026-12-12",
          rawStatus: "Scheduled delivery by 8:00 PM",
          timeKind: "local",
          timeValue: "2026-12-12T20:00",
        },
      ]),
    ).toBe("by 8:00 PM");
    expect(
      resolveEtaWindow("2026-12-12", [
        {
          day: "2026-12-12",
          rawStatus: "Expected delivery 2026-12-12 14:45:00",
          timeKind: "local",
          timeValue: "2026-12-12T14:45:00",
        },
      ]),
    ).toBe("2:45 PM");
    expect(
      resolveEtaWindow("2026-12-12", [
        {
          day: "2026-12-12",
          rawStatus: "Expected delivery",
          timeKind: "local",
          timeValue: "2026-12-12T23:59:00",
        },
      ]),
    ).toBeNull();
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
