import { recordShipmentEvidenceInput } from "@cubby/schemas/shipment-evidence";
import { describe, expect, it } from "vite-plus/test";

import {
  normalizeParcelDelivery,
  parcelEventKind,
  parseParcelDate,
  readParcelDeliveries,
  type ParcelDelivery,
} from "./normalize";

// Same household local day in Los Angeles (12:00 PST / 13:00 PDT).
const capturedOn = (day: string) => new Date(`${day}T20:00:00Z`);
const context = (day = "2026-12-09") => ({
  externalAccountKey: "parcel:00000000-0000-4000-8000-000000000001",
  capturedAt: capturedOn(day),
});

describe("parseParcelDate", () => {
  const at = capturedOn("2026-12-09");

  it("reads FedEx's worded date with a 24-hour clock", () => {
    expect(parseParcelDate("December 9, 2026 11:51", at)).toEqual({
      kind: "local",
      value: "2026-12-09T11:51",
      timezone: null,
    });
  });

  it("reads UPS and OnTrac ISO-like clocks, keeping printed seconds", () => {
    expect(parseParcelDate("2026-12-02 11:57", at)).toEqual({
      kind: "local",
      value: "2026-12-02T11:57",
      timezone: null,
    });
    expect(parseParcelDate("2026-12-03 16:04:51", at)).toEqual({
      kind: "local",
      value: "2026-12-03T16:04:51",
      timezone: null,
    });
  });

  it("reads USPS's 12-hour clock", () => {
    expect(parseParcelDate("December 8, 2026 11:13 AM", at)).toEqual({
      kind: "local",
      value: "2026-12-08T11:13",
      timezone: null,
    });
    expect(parseParcelDate("December 8, 2026 12:05 AM", at)?.value).toBe(
      "2026-12-08T00:05",
    );
  });

  it("infers the year of Amazon's yearless weekday dates", () => {
    expect(parseParcelDate("Tuesday, December 8 5:06 PM", at)).toEqual({
      kind: "local",
      value: "2026-12-08T17:06",
      timezone: null,
    });
  });

  it("reads Amazon's trailing-space date-only form as a calendar day", () => {
    expect(parseParcelDate("Sunday, December 6 ", at)).toEqual({
      kind: "date",
      value: "2026-12-06",
    });
  });

  it("resolves Amazon dates across the December to January rollover", () => {
    const january = capturedOn("2027-01-02");
    expect(parseParcelDate("Wednesday, December 30 3:15 PM", january)).toEqual({
      kind: "local",
      value: "2026-12-30T15:15",
      timezone: null,
    });
    expect(parseParcelDate("Friday, January 1 9:00 AM", january)?.value).toBe(
      "2027-01-01T09:00",
    );
  });

  it("lets the printed weekday pick an earlier year", () => {
    // 2026-12-10 is a Thursday; 2025-12-10 is a Wednesday.
    expect(parseParcelDate("Wednesday, December 10", at)).toEqual({
      kind: "date",
      value: "2025-12-10",
    });
    expect(parseParcelDate("Thursday, December 10", at)).toEqual({
      kind: "date",
      value: "2026-12-10",
    });
  });

  it("leaves a printed weekday no candidate year matches undated", () => {
    // December 8 is a Tuesday in 2026 and a Monday in 2025; 2027 is past the capture.
    expect(parseParcelDate("Friday, December 8", at)).toBeNull();
    expect(parseParcelDate("December 8", at)).toEqual({
      kind: "date",
      value: "2026-12-08",
    });
  });

  it("allows a yearless date up to two days after the capture", () => {
    expect(
      parseParcelDate("Saturday, January 2", capturedOn("2026-12-31")),
    ).toEqual({ kind: "date", value: "2027-01-02" });
  });

  it("refuses wording it cannot date instead of guessing", () => {
    expect(parseParcelDate("", at)).toBeNull();
    expect(parseParcelDate("yesterday", at)).toBeNull();
    expect(parseParcelDate("February 30, 2026 10:00", at)).toBeNull();
    expect(parseParcelDate("2026-12-02 25:00", at)).toBeNull();
  });
});

describe("parcelEventKind", () => {
  it("names milestones and leaves forecasts and plain scans alone", () => {
    expect(parcelEventKind("Out for Delivery")).toBe("out_for_delivery");
    expect(parcelEventKind("Delivered, In/At Mailbox")).toBe("delivered");
    expect(parcelEventKind("Will be delivered tomorrow")).toBeNull();
    expect(parcelEventKind("Delivery attempted - no access")).toBe(
      "delivery_attempt",
    );
    expect(parcelEventKind("Shipping Label Created")).toBe("label_created");
    expect(parcelEventKind("Arrived at Facility")).toBeNull();
  });

  it("reads negated, failed and exceptional deliveries before the delivered rule", () => {
    expect(parcelEventKind("Package could not be delivered")).toBe(
      "delivery_attempt",
    );
    expect(parcelEventKind("We were unable to deliver your package")).toBe(
      "delivery_attempt",
    );
    expect(parcelEventKind("Package not delivered - business closed")).toBe(
      "delivery_attempt",
    );
    expect(parcelEventKind("Couldn't deliver: no secure location")).toBe(
      "delivery_attempt",
    );
    expect(parcelEventKind("Undeliverable as addressed")).toBe("exception");
    expect(parcelEventKind("Returned to sender: not delivered")).toBe(
      "returned",
    );
    expect(parcelEventKind("Delivered, Front Door/Porch")).toBe("delivered");
  });

  it("reads the customer's own pickup as delivered and the carrier's as possession", () => {
    expect(parcelEventKind("Package picked up by customer.")).toBe("delivered");
    expect(parcelEventKind("Collected by the recipient")).toBe("delivered");
    expect(parcelEventKind("Picked up")).toBe("carrier_possession");
    expect(parcelEventKind("Picked up by carrier")).toBe("carrier_possession");
    for (const wording of [
      "Package available for pickup.",
      "Ready to be picked up by customer",
      "Package was not picked up by customer",
      "Hasn't been picked up by the recipient",
    ])
      expect(parcelEventKind(wording)).toBeNull();
  });

  it("never reads a contracted negation or a forecast as delivered", () => {
    for (const wording of [
      "The package hasn't been delivered",
      "Your parcel wasn’t delivered today",
      "Package to be delivered tomorrow",
      "Expected to be delivered Friday",
      "Due to be delivered by 8 PM",
    ])
      expect(parcelEventKind(wording)).not.toBe("delivered");
  });
});

describe("unaffirmed delivery wording", () => {
  it.each([
    "The package hasn't been delivered",
    "Package to be delivered tomorrow",
  ])("keeps %j undelivered, with no delivered scan to push", (wording) => {
    const normalized = normalizeParcelDelivery(
      ups({ events: [{ event: wording, date: "2026-12-09 10:30" }] }),
      context(),
    );
    expect(normalized.delivered).toBe(false);
    // Push admission reads only non-estimate `delivered` observations.
    expect(
      normalized.packet?.observations.filter(
        (observation) =>
          observation.kind === "delivered" &&
          observation.timeBasis !== "estimate",
      ),
    ).toEqual([]);
  });
});

const ups = (overrides: Partial<ParcelDelivery> = {}): ParcelDelivery => ({
  carrier_code: "ups",
  description: "Synthetic order",
  status_code: 2,
  tracking_number: "1Z999AA10123456784",
  events: [
    {
      event: "Arrived at Facility",
      date: "2026-12-08 21:10",
      location: "Example City, CA",
    },
    { event: "Shipper created a label", date: "2026-12-07 09:02" },
  ],
  ...overrides,
});

describe("normalizeParcelDelivery", () => {
  it("builds a valid carrier_api evidence packet from scans and the estimate", () => {
    const normalized = normalizeParcelDelivery(
      ups({ timestamp_expected: Date.UTC(2026, 11, 10, 20) / 1000 }),
      context(),
    );
    expect(normalized.packet?.trackingNumber).toBe("1Z999AA10123456784");
    expect(normalized.packet?.carrierName).toBe("UPS");
    expect(normalized.packet?.sourceShipmentKey).toBe(
      "parcel:ups:1Z999AA10123456784",
    );
    expect(normalized.packet?.observations.map((o) => o.kind)).toEqual([
      "in_transit",
      "label_created",
      "delivered",
    ]);
    expect(normalized.packet?.observations.at(-1)).toMatchObject({
      timeBasis: "estimate",
      time: { kind: "instant", value: "2026-12-10T20:00:00.000Z" },
    });
    expect(normalized.expectedDay).toBe("2026-12-10");
    expect(normalized.lastEventDay).toBe("2026-12-08");
    expect(normalized.delivered).toBe(false);
    expect(normalized.emptyDeliveredWarning).toBe(false);
    expect(() =>
      recordShipmentEvidenceInput.parse({
        source: normalized.source,
        purchaseId: null,
        shipments: [normalized.packet],
      }),
    ).not.toThrow();
  });

  it("keeps the capture content identical across polls of an unchanged delivery", () => {
    const first = normalizeParcelDelivery(ups(), context());
    const second = normalizeParcelDelivery(ups(), {
      ...context(),
      capturedAt: new Date(context().capturedAt.getTime() + 3_600_000),
    });
    expect(second.source.content).toBe(first.source.content);
    expect(second.packet?.observations).toEqual(first.packet?.observations);
  });

  it("never records a scanless completed delivery as delivered", () => {
    const normalized = normalizeParcelDelivery(
      ups({ status_code: 0, events: [] }),
      context(),
    );
    expect(normalized.emptyDeliveredWarning).toBe(true);
    expect(normalized.delivered).toBe(false);
    expect(normalized.packet).toBeNull();
  });

  it("uses a usable estimate when Parcel's preferred bound cannot be read", () => {
    const normalized = normalizeParcelDelivery(
      ups({
        events: [],
        timestamp_expected_end: 0,
        date_expected_end: "not a date",
        date_expected: "2026-12-17",
      }),
      context(),
    );
    expect(normalized.expectedDay).toBe("2026-12-17");
  });

  it("keeps completed deliveries with unreadable scans open", () => {
    const normalized = normalizeParcelDelivery(
      ups({
        status_code: 0,
        events: [{ event: "Delivered", date: "not a date" }],
        date_expected: "2026-12-17",
      }),
      context(),
    );
    expect(normalized.emptyDeliveredWarning).toBe(true);
    expect(normalized.delivered).toBe(false);
    expect(normalized.expectedDay).toBe("2026-12-17");
  });

  it("marks the newest unlabelled scan delivered when Parcel completed it with scans", () => {
    const normalized = normalizeParcelDelivery(
      ups({
        status_code: 0,
        events: [{ event: "Left at front door", date: "2026-12-09 10:30" }],
      }),
      context(),
    );
    expect(normalized.delivered).toBe(true);
    expect(normalized.packet?.observations).toHaveLength(1);
    expect(normalized.packet?.observations[0]?.kind).toBe("delivered");
  });

  it("keys an Amazon order delivery by order and shipment, not as a tracking number", () => {
    const normalized = normalizeParcelDelivery(
      {
        carrier_code: "amzlus",
        status_code: 4,
        tracking_number: "111-0000000-0000001",
        extra_information: "SyntheticShipA1",
        events: [
          { event: "Out for delivery", date: "Wednesday, December 9 7:42 AM" },
          {
            event: "Package arrived at a carrier facility",
            date: "Tuesday, December 8 5:06 PM",
          },
        ],
      },
      context(),
    );
    expect(normalized.amazon).toEqual({
      orderId: "111-0000000-0000001",
      shipmentId: "SyntheticShipA1",
    });
    expect(normalized.trackingNumber).toBeNull();
    expect(normalized.outForDelivery).toBe(true);
    expect(normalized.packet).toMatchObject({
      trackingNumber: null,
      sourceShipmentKey: "amazon:111-0000000-0000001:SyntheticShipA1",
      carrierName: "Amazon Logistics",
    });
    expect(normalized.packet?.distinctPackageEvidence).toContain(
      "111-0000000-0000001",
    );
    expect(() =>
      recordShipmentEvidenceInput.parse({
        source: normalized.source,
        purchaseId: null,
        shipments: [normalized.packet],
      }),
    ).not.toThrow();
  });
});

describe("readParcelDeliveries", () => {
  it("keeps valid deliveries and counts malformed ones", () => {
    expect(
      readParcelDeliveries({
        success: true,
        deliveries: [ups(), { carrier_code: "ups" }],
      }),
    ).toMatchObject({ deliveries: [{ carrier_code: "ups" }], malformed: 1 });
    expect(readParcelDeliveries({ success: true, deliveries: [] })).toEqual({
      deliveries: [],
      malformed: 0,
    });
  });

  it("refuses anything but Parcel's success envelope", () => {
    for (const payload of [
      null,
      {},
      "<html></html>",
      { deliveries: [] },
      { success: false, deliveries: [] },
      { success: "true", deliveries: [] },
      { success: true },
      { success: true, deliveries: {} },
    ])
      expect(readParcelDeliveries(payload)).toBeNull();
  });
});

describe("normalizeParcelDelivery edge cases", () => {
  it("never records a failed attempt as delivered, whatever its newest wording", () => {
    const attempt = normalizeParcelDelivery(
      ups({
        status_code: 6,
        events: [
          { event: "Package could not be delivered", date: "2026-12-09 10:30" },
          ...ups().events!,
        ],
      }),
      context(),
    );
    expect(attempt.delivered).toBe(false);
    expect(attempt.packet?.observations[0]?.kind).toBe("delivery_attempt");
    const exception = normalizeParcelDelivery(
      ups({
        status_code: 7,
        events: [{ event: "Delivered", date: "2026-12-09 10:30" }],
      }),
      context(),
    );
    expect(exception.delivered).toBe(false);
    expect(exception.packet?.observations[0]?.kind).toBe("exception");
  });

  it("ignores out-of-range estimate epochs instead of throwing", () => {
    for (const stamp of [5, 1e15, -1, Number.MAX_VALUE]) {
      const normalized = normalizeParcelDelivery(
        ups({ timestamp_expected: stamp, date_expected: "2026-12-11 18:00" }),
        context(),
      );
      expect(normalized.packet?.observations.at(-1)).toMatchObject({
        timeBasis: "estimate",
        time: { kind: "local", value: "2026-12-11T18:00" },
      });
    }
  });

  it("drops a completed scan dated past the intake bound but keeps the rest", () => {
    const normalized = normalizeParcelDelivery(
      ups({
        events: [
          { event: "Arrived at Facility", date: "2099-01-01 10:00" },
          ...ups().events!,
        ],
      }),
      context(),
    );
    expect(
      normalized.packet?.observations.map((observation) => observation.time),
    ).not.toContainEqual(
      expect.objectContaining({ value: "2099-01-01T10:00" }),
    );
    expect(normalized.packet?.observations).toHaveLength(2);
  });
});
