import type { ShipmentObservationInput } from "@cubby/schemas/shipment-evidence";
import { describe, expect, it } from "vite-plus/test";

import {
  classifyShipmentActivity,
  reconcileShipmentTimeline,
  shipmentEventSummary,
  shipmentMilestones,
} from "./timeline";

const event = (
  kind: ShipmentObservationInput["kind"],
  value: string,
): ShipmentObservationInput => ({
  kind,
  time: { kind: "instant", value },
  sourceEventKey: null,
  rawStatus: "Synthetic carrier status",
  location: null,
  carrierId: null,
  carrierName: "Synthetic Carrier",
  trackingNumber: "EXAMPLE-123",
});

describe("shipment evidence reconciliation", () => {
  it("keeps forecast and notification dates out of exact delivery milestones", () => {
    const forecast = {
      ...event("delivered", "2026-06-06T09:00:00Z"),
      timeBasis: "estimate",
    } satisfies ShipmentObservationInput;
    const notification = {
      ...forecast,
      timeBasis: "notification_received",
    } satisfies ShipmentObservationInput;
    expect(shipmentMilestones([forecast], null).deliveredAt).toBeNull();
    expect(shipmentMilestones([notification], null).deliveredAt).toBeNull();
    const timeline = reconcileShipmentTimeline([
      { id: "forecast", event: forecast, superseded: false },
      { id: "notification", event: notification, superseded: false },
      {
        id: "stated",
        event: { ...forecast, timeBasis: "stated_event" },
        superseded: false,
      },
    ]);
    expect(timeline).toHaveLength(3);
    expect(shipmentEventSummary(timeline).eventCount).toBe(3);
    expect(
      shipmentEventSummary([{ event: forecast, observationIds: ["forecast"] }]),
    ).toMatchObject({
      eventCount: 1,
      firstEventDate: "2026-06-06",
      lastEventDate: "2026-06-06",
    });
  });

  it("combines clear duplicate reports without losing their source handles", () => {
    const delivery = event("delivered", "2026-06-06T09:00:00Z");
    const result = reconcileShipmentTimeline([
      { id: "one", event: delivery, superseded: false },
      {
        id: "two",
        event: { ...delivery, rawStatus: "Your package arrived" },
        superseded: false,
      },
      { id: "old", event: delivery, superseded: true },
    ]);
    expect(result).toEqual([
      { event: delivery, observationIds: ["one", "two"] },
    ]);
  });

  it("sorts mixed instant, date, and local observations chronologically with future estimates last", () => {
    const smsEstimate: ShipmentObservationInput = {
      ...event("delivered", "2026-12-11T18:45:00Z"),
      time: {
        kind: "local",
        value: "2026-12-11T10:45",
        timezone: "America/Los_Angeles",
      },
      timeBasis: "estimate",
      rawStatus:
        "UPS: 1Z999AA10123456784 delivering tomorrow 10:45 AM - 2:45 PM.",
    };
    const facilityScan: ShipmentObservationInput = {
      ...event("in_transit", "2026-12-11T02:17:00Z"),
      time: { kind: "local", value: "2026-12-10T18:17", timezone: null },
      timeBasis: "stated_event",
      rawStatus: "Arrived at Facility",
    };
    const parcelEstimate: ShipmentObservationInput = {
      ...event("delivered", "2026-12-11T22:45:00Z"),
      time: { kind: "local", value: "2026-12-11T14:45:00", timezone: null },
      timeBasis: "estimate",
      rawStatus: "Expected delivery 2026-12-11 14:45:00",
    };
    const shopTransit: ShipmentObservationInput = {
      ...event("in_transit", "2026-12-10T17:41:58Z"),
      timeBasis: "stated_event",
    };
    const labelScan: ShipmentObservationInput = {
      ...event("label_created", "2026-12-10T16:01:00Z"),
      time: { kind: "local", value: "2026-12-10T08:01", timezone: null },
      timeBasis: "stated_event",
    };
    const undated: ShipmentObservationInput = {
      ...event("unknown", "2026-12-10T00:00:00Z"),
      time: { kind: "unknown" },
    };
    const timeline = reconcileShipmentTimeline([
      { id: "undated", event: undated, superseded: false },
      { id: "parcel-eta", event: parcelEstimate, superseded: false },
      { id: "sms-eta", event: smsEstimate, superseded: false },
      { id: "facility", event: facilityScan, superseded: false },
      { id: "shop", event: shopTransit, superseded: false },
      { id: "label", event: labelScan, superseded: false },
    ]);
    expect(timeline.map((item) => item.observationIds[0])).toEqual([
      "label",
      "shop",
      "facility",
      "sms-eta",
      "parcel-eta",
      "undated",
    ]);
  });

  it("combines duplicate local wall-clock scans with matching status, location, and carrier", () => {
    const first: ShipmentObservationInput = {
      ...event("carrier_possession", "2026-12-13T00:00:00Z"),
      sourceEventKey: "December 13, 2026 2:15 PM|Acceptance|SYNTHETIC PORT",
      time: { kind: "local", value: "2026-12-13T14:15", timezone: null },
      rawStatus: "Acceptance",
      location: "SYNTHETIC PORT",
    };
    const duplicate: ShipmentObservationInput = {
      ...first,
      sourceEventKey: "2026-12-13 14:15|Acceptance|SYNTHETIC PORT",
      time: { kind: "local", value: "2026-12-13T14:15:00", timezone: null },
    };
    const distinct: ShipmentObservationInput = {
      ...first,
      time: { kind: "local", value: "2026-12-13T15:00", timezone: null },
    };
    const result = reconcileShipmentTimeline([
      { id: "one", event: first, superseded: false },
      { id: "two", event: duplicate, superseded: false },
      { id: "three", event: distinct, superseded: false },
    ]);
    expect(result).toHaveLength(2);
    expect(result[0]?.observationIds).toEqual(["one", "two"]);
    expect(result[1]?.observationIds).toEqual(["three"]);
  });

  it("retains repeated scans with unknown times as separate occurrences", () => {
    const scan: ShipmentObservationInput = {
      ...event("in_transit", "2026-06-03T09:00:00Z"),
      time: { kind: "unknown" },
    };
    expect(
      reconcileShipmentTimeline([
        { id: "one", event: scan, superseded: false },
        { id: "two", event: scan, superseded: false },
      ]),
    ).toHaveLength(2);
  });

  it("summarizes distinct current events without substituting unknown event times", () => {
    const first = event("label_created", "2026-06-01T09:00:00Z");
    const last = event("delivered", "2026-06-03T10:30:00Z");
    const unknown = {
      ...first,
      time: { kind: "unknown" },
    } satisfies ShipmentObservationInput;
    const timeline = reconcileShipmentTimeline([
      { id: "first", event: first, superseded: false },
      { id: "duplicate", event: first, superseded: false },
      { id: "last", event: last, superseded: false },
      { id: "unknown", event: unknown, superseded: false },
      {
        id: "old",
        event: event("delivered", "2026-06-09T00:00:00Z"),
        superseded: true,
      },
    ]);
    expect(shipmentEventSummary(timeline)).toEqual({
      firstEventDate: "2026-06-01",
      lastEventDate: "2026-06-03",
      eventSpanHours: 49.5,
      eventSpanLabel: "49.5h",
      eventCount: 3,
    });
    expect(shipmentEventSummary(timeline.slice(0, 1))).toMatchObject({
      eventSpanHours: null,
    });
    expect(shipmentEventSummary([])).toEqual({
      firstEventDate: null,
      lastEventDate: null,
      eventSpanHours: null,
      eventSpanLabel: null,
      eventCount: 0,
    });
  });

  it("uses a single local event's date for both endpoints without inventing elapsed hours", () => {
    const local = {
      ...event("delivered", "2026-06-03T09:00:00Z"),
      time: {
        kind: "local",
        value: "2026-06-03T09:00:00",
        timezone: "America/Los_Angeles",
      },
    } satisfies ShipmentObservationInput;
    expect(
      shipmentEventSummary(
        reconcileShipmentTimeline([
          { id: "local", event: local, superseded: false },
        ]),
      ),
    ).toEqual({
      firstEventDate: "2026-06-03",
      lastEventDate: "2026-06-03",
      eventSpanHours: null,
      eventSpanLabel: null,
      eventCount: 1,
    });
  });

  it("keeps calendar-day precision for coarse endpoints, including mixed time precision", () => {
    const coarse = {
      ...event("label_created", "2026-06-01T00:00:00Z"),
      time: { kind: "date", value: "2026-06-01" },
    } satisfies ShipmentObservationInput;
    const local = {
      ...coarse,
      time: { kind: "local", value: "June 5 morning", timezone: null },
    } satisfies ShipmentObservationInput;
    const summary = (last: ShipmentObservationInput) =>
      shipmentEventSummary(
        reconcileShipmentTimeline([
          { id: "first", event: coarse, superseded: false },
          { id: "last", event: last, superseded: false },
          { id: "local", event: local, superseded: false },
        ]),
      );
    expect(
      summary({ ...coarse, time: { kind: "date", value: "2026-06-03" } }),
    ).toMatchObject({
      firstEventDate: "2026-06-01",
      lastEventDate: "2026-06-03",
      eventSpanHours: 48,
      eventSpanLabel: "2d",
      eventCount: 3,
    });
    expect(
      summary(event("delivered", "2026-06-03T23:30:00-02:00")),
    ).toMatchObject({
      eventSpanHours: 48,
      eventSpanLabel: "2d",
    });
  });

  it("measures transit across carrier handoffs using first possession", () => {
    const result = shipmentMilestones(
      [
        event("vendor_shipped", "2026-06-02T09:00:00Z"),
        event("carrier_possession", "2026-06-03T09:00:00Z"),
        event("carrier_possession", "2026-06-04T09:00:00Z"),
        event("delivered", "2026-06-06T09:00:00Z"),
      ],
      "2026-06-01T09:00:00Z",
    );
    expect(result).toMatchObject({
      fulfillmentHours: 48,
      transitHours: 72,
      totalWaitHours: 120,
    });
  });

  it("does not substitute a label or vendor shipped event for possession", () => {
    expect(
      shipmentMilestones(
        [
          event("label_created", "2026-06-02T09:00:00Z"),
          event("vendor_shipped", "2026-06-02T09:00:00Z"),
          event("delivered", "2026-06-06T09:00:00Z"),
        ],
        "2026-06-01T09:00:00Z",
      ),
    ).toMatchObject({
      carrierPossessionAt: null,
      fulfillmentHours: null,
      transitHours: null,
      totalWaitHours: 120,
    });
  });

  it("preserves unknown date precision and conflicting delivery reports", () => {
    const result = shipmentMilestones(
      [
        event("carrier_possession", "2026-06-03T09:00:00Z"),
        event("delivered", "2026-06-06T09:00:00Z"),
        event("delivered", "2026-06-06T11:00:00Z"),
      ],
      "2026-06-01",
    );
    expect(result).toMatchObject({
      deliveredAt: null,
      fulfillmentHours: null,
      transitHours: null,
      totalWaitHours: null,
    });
    expect(result.conflicts).toContain(
      "Sources report different delivery times.",
    );
  });
});

describe("shipment activity", () => {
  const createdAt = new Date("2026-06-02T03:00:00Z");
  const classify = (...events: ShipmentObservationInput[]) =>
    classifyShipmentActivity(
      reconcileShipmentTimeline(
        events.map((event, index) => ({
          id: String(index),
          event,
          superseded: false,
        })),
      ),
      createdAt,
    );

  it("prefers verified delivery over subsequent observations", () => {
    expect(
      classify(
        event("delivered", "2026-06-04T03:00:00Z"),
        event("returned", "2026-06-05T20:00:00Z"),
      ),
    ).toEqual({ shipmentStatus: "delivered", activityDate: "2026-06-03" });
  });

  it("uses the latest dated non-estimate in the source's local day", () => {
    expect(
      classify(
        {
          ...event("in_transit", ""),
          time: { kind: "local", value: "2026-06-03T18:00", timezone: null },
        },
        {
          ...event("delivered", "2026-06-09T14:00:00Z"),
          timeBasis: "estimate",
        },
        { ...event("unknown", ""), time: { kind: "unknown" } },
      ),
    ).toEqual({ shipmentStatus: "in_transit", activityDate: "2026-06-03" });
  });

  it("gets status from undated or forecast-only evidence", () => {
    expect(
      classify({
        ...event("delivered", "2026-06-09T14:00:00Z"),
        timeBasis: "estimate",
      }),
    ).toEqual({ shipmentStatus: "delivered", activityDate: "2026-06-01" });
    expect(
      classify({ ...event("exception", ""), time: { kind: "unknown" } }),
    ).toEqual({ shipmentStatus: "exception", activityDate: "2026-06-01" });
  });

  it("uses the household-local creation day when evidence is absent", () => {
    expect(classify()).toEqual({
      shipmentStatus: "created",
      activityDate: "2026-06-01",
    });
  });
});
