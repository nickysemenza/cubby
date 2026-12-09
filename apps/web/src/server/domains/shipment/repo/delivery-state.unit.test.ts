import { describe, expect, it } from "vitest";

import {
  deriveEffectiveDeliveryStatus,
  deriveShipmentDeliveryState,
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
    ).toMatchObject({ status: "delivered", lifecycle: "closed" });
    expect(
      deriveShipmentDeliveryState(row({ closed: true }), "2026-11-20"),
    ).toMatchObject({ status: null, lifecycle: "closed" });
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
