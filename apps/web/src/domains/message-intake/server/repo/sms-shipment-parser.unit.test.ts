import { describe, expect, it } from "vite-plus/test";

import {
  parseSmsShipment,
  statedClock,
  statedDay,
  trackingNumbersInText,
} from "./sms-shipment-parser";

// 2026-07-15 is a Wednesday in America/Los_Angeles.
const receivedAt = "2026-07-15T17:00:00-07:00";
const TRACKING = "1Z999AA10123456784";

describe("SMS shipment parser", () => {
  it("reads a delivered text with its tracking number", () => {
    const parsed = parseSmsShipment({
      content: `UPS: Your package ${TRACKING} was delivered today at 2:14 PM.`,
      receivedAt,
    });
    expect(parsed).toMatchObject({
      carrierName: "UPS",
      trackingNumber: TRACKING,
    });
    expect(parsed?.observations).toEqual([
      {
        sourceEventKey: "sms:delivered:2026-07-15T14:14",
        kind: "delivered",
        time: {
          kind: "local",
          value: "2026-07-15T14:14",
          timezone: "America/Los_Angeles",
        },
        timeBasis: "stated_event",
        rawStatus: `UPS: Your package ${TRACKING} was delivered today at 2:14 PM.`,
      },
    ]);
  });

  it("does not turn a negative delivery statement into a delivery event", () => {
    expect(
      parseSmsShipment({
        content: `UPS package ${TRACKING} has not been delivered.`,
        receivedAt,
      }),
    ).toBeNull();
  });

  it("reads the stated clock from prose outside the link", () => {
    const parsed = parseSmsShipment({
      content: `UPS package ${TRACKING} was delivered today https://example.com/9:30am at 2pm`,
      receivedAt,
    });
    expect(parsed?.observations[0]?.time).toMatchObject({
      kind: "local",
      value: "2026-07-15T14:00",
    });
  });

  it("can infer neighboring leap years only within the date window", () => {
    expect(statedDay("delivering 2/29", "2023-12-15")).toBe("2024-02-29");
    expect(statedDay("delivered 2/29", "2025-01-01")).toBeNull();
    expect(statedDay("delivering 2/29/2023", "2023-02-28")).toBeNull();
    expect(statedDay("delivering Feb 29, 2023", "2023-02-28")).toBeNull();
  });

  it("records a delivery window as an estimate at its start and strips opt-out boilerplate", () => {
    for (const content of [
      `UPS: Your package ${TRACKING} is scheduled for delivery tomorrow 10:45 AM - 2:45 PM.`,
      `UPS: ${TRACKING} delivering tomorrow 10:45 AM - 2:45 PM. Change Delivery: ups.com/su/Synth00. Reply STOP to cancel msgs`,
    ]) {
      const parsed = parseSmsShipment({ content, receivedAt });
      expect(parsed?.observations).toEqual([
        expect.objectContaining({
          kind: "delivered",
          timeBasis: "estimate",
          time: {
            kind: "local",
            value: "2026-07-16T10:45",
            timezone: "America/Los_Angeles",
          },
        }),
      ]);
      expect(parsed?.observations[0]?.rawStatus).not.toMatch(
        /change delivery|reply stop/iu,
      );
    }
  });

  it("recognizes FedEx carrier-possession alerts with embedded tracking links", () => {
    const parsed = parseSmsShipment({
      content:
        "FedEx: We've received your package. fedex.com/t/123456789012/en_US",
      receivedAt,
    });
    expect(parsed).toMatchObject({
      carrierName: "FedEx",
      trackingNumber: "123456789012",
      observations: [
        expect.objectContaining({
          kind: "carrier_possession",
          timeBasis: "notification_received",
        }),
      ],
    });
  });

  it("stamps out-for-delivery as of the notification day", () => {
    const parsed = parseSmsShipment({
      content: `Your package ${TRACKING} is out for delivery.`,
      receivedAt,
    });
    expect(parsed?.observations).toEqual([
      expect.objectContaining({
        kind: "out_for_delivery",
        timeBasis: "notification_received",
        time: { kind: "date", value: "2026-07-15" },
      }),
    ]);
  });

  it("reads on-the-way and customs wording as in transit now, not an ETA", () => {
    const parsed = parseSmsShipment({
      content: `UPS: ${TRACKING} from SYNTHETIC CO cleared customs and is on the way.`,
      receivedAt,
    });
    expect(parsed?.observations).toEqual([
      expect.objectContaining({
        kind: "in_transit",
        timeBasis: "notification_received",
        time: { kind: "date", value: "2026-07-15" },
      }),
    ]);
  });

  it("reads the shipper UPS prints in capitals and its delivery window", () => {
    const parsed = parseSmsShipment({
      content:
        "UPS: Delivery Update. ups.com/su/Synth01 Expect your SYNTHETIC CO WH 3 package on 07/18/2026 between 10:30 AM and 1:30 PM. Reply STOP to cancel msgs",
      receivedAt,
    });
    expect(parsed).toMatchObject({
      carrierName: "UPS",
      trackingNumber: null,
      vendorName: "SYNTHETIC CO WH 3",
    });
    expect(parsed?.observations).toEqual([
      expect.objectContaining({
        kind: "delivered",
        timeBasis: "estimate",
        time: expect.objectContaining({ value: "2026-07-18T10:30" }),
      }),
    ]);
  });

  it("reads a window with no day as today's estimate", () => {
    const parsed = parseSmsShipment({
      content:
        "UPS: Almost There. ups.com/su/Synth02 Expect your SYNTHETIC CO package between 10:45 AM and 1:45 PM. Reply STOP to cancel msgs",
      receivedAt,
    });
    expect(parsed?.vendorName).toBe("SYNTHETIC CO");
    expect(parsed?.observations).toEqual([
      expect.objectContaining({
        kind: "delivered",
        timeBasis: "estimate",
        time: expect.objectContaining({ value: "2026-07-15T10:45" }),
      }),
    ]);
  });

  it("keeps a trackingless notice's seller and order number", () => {
    const parsed = parseSmsShipment({
      content:
        "A package from Synthetic Outfitters was delivered. Order #SYN-12345",
      receivedAt,
    });
    expect(parsed).toMatchObject({
      trackingNumber: null,
      vendorName: "Synthetic Outfitters",
      orderId: "SYN-12345",
    });
  });

  it("reads a customer pickup as delivery", () => {
    expect(
      parseSmsShipment({
        content: `UPS: Package ${TRACKING} was picked up by customer.`,
        receivedAt,
      }),
    ).toMatchObject({ observations: [{ kind: "delivered" }] });
  });

  it("returns null without a status or without any package handle", () => {
    expect(
      parseSmsShipment({ content: "Hello from Synthetic Co", receivedAt }),
    ).toBeNull();
    expect(
      parseSmsShipment({ content: "Your package was delivered.", receivedAt }),
    ).toBeNull();
  });

  it("finds tracking numbers in carrier links", () => {
    expect(
      trackingNumbersInText(
        `Track: https://www.ups.com/track?tracknum=${TRACKING}`,
      ),
    ).toEqual([{ number: TRACKING, carrier: "UPS" }]);
  });

  it("resolves stated days and clocks relative to the received day", () => {
    expect(statedDay("arriving tomorrow", "2026-07-15")).toBe("2026-07-16");
    expect(statedDay("arriving Friday", "2026-07-15")).toBe("2026-07-17");
    expect(statedDay("arriving 7/20", "2026-07-15")).toBe("2026-07-20");
    expect(statedDay("arriving Dec 30", "2027-01-02")).toBe("2026-12-30");
    expect(statedClock("by 12:30 AM")).toBe("00:30");
    expect(statedClock("before 8:00P.")).toBe("20:00");
    expect(statedClock("at 11:51A.")).toBe("11:51");
    expect(statedClock("around noon")).toBe("12:00");
    expect(statedClock("soon")).toBeNull();
  });
});
