import type { ShipmentCarrierClaim } from "@cubby/schemas/shipment-evidence";
import { describe, expect, it } from "vite-plus/test";

import {
  carrierClaimsConflict,
  deliveryFieldCodes,
  readsAsCarrierName,
  retainedCarrierClaim,
} from "./carrier-evidence";

type Explicit = Parameters<typeof carrierClaimsConflict>[0][number];
const claim = (
  trackingNumber: string,
  carrierName: string,
  carrier: Explicit["carrier"] = null,
): Explicit => ({
  claim: {
    trackingNumber,
    carrierName,
    role: "carrier",
    service: null,
    evidence: { kind: "label", quote: carrierName },
  } satisfies ShipmentCarrierClaim,
  carrier,
});
const vendorNamed = (id: string, name: string): Explicit["carrier"] =>
  ({
    id,
    name,
    aliases: [],
    shortcode: "VEN-TEST",
    code: "VEN-TEST",
  }) as unknown as Explicit["carrier"];

describe("carrierClaimsConflict", () => {
  // Synthetic numbers shaped like each carrier's format.
  const amazon = "TBA123456789012";
  const ups = "1Z0000000000000001";

  it("treats spellings of one carrier family as one carrier", () => {
    expect(
      carrierClaimsConflict([
        claim(amazon, "AmazonShipping"),
        claim(amazon, "Amazon Logistics"),
        claim(amazon, "Swiship", vendorNamed("v-1", "Amazon Shipping")),
      ]),
    ).toBe(false);
    expect(
      carrierClaimsConflict([
        claim("GFUS01234567890", "GOFO Express"),
        claim("GFUS01234567890", "Cirro E-Commerce"),
      ]),
    ).toBe(false);
  });

  it("ignores an unresolved literal beside a format-proven number", () => {
    expect(
      carrierClaimsConflict([
        claim(amazon, "Amazon Shipping"),
        claim(amazon, "Synthetic Relay Carrier"),
      ]),
    ).toBe(false);
    expect(
      carrierClaimsConflict([
        claim(ups, "UPS"),
        claim(ups, "Synthetic Relay Carrier"),
      ]),
    ).toBe(false);
  });

  it("keeps distinct families on one number as a handoff conflict", () => {
    expect(carrierClaimsConflict([claim(ups, "UPS"), claim(ups, "USPS")])).toBe(
      true,
    );
    expect(
      carrierClaimsConflict([
        claim("999988887777", "FedEx"),
        claim("999988887777", "Synthetic Relay Carrier"),
      ]),
    ).toBe(true);
  });
});

describe("readsAsCarrierName", () => {
  it.each([
    "FedEx",
    "FedEx Home Delivery",
    "UPS",
    "USPS",
    "US Postal Service",
    "DHL Express",
    "OnTrac",
    "LaserShip",
    "Amazon Logistics",
    "Royal Mail",
    "Canada Post",
    "GLS",
    "Purolator",
    "Spee-Dee Delivery",
    "Synthetic Relay Carrier",
  ])("keeps %s as a carrier name", (name) => {
    expect(readsAsCarrierName(name)).toBe(true);
  });

  it.each([
    "Tracking details",
    "Tracking information",
    "Shipping details",
    "Shipment details",
    "Delivery details",
    "Package details",
    "Order details",
    "Tracking summary",
    "Delivery status",
    "Shipment status",
    "Your shipment",
    "Track your package",
    "Shipping & delivery",
    "Tracking",
    "Shipping",
    "Delivery",
    "Monday, June 1",
  ])("drops the heading %s", (name) => {
    expect(readsAsCarrierName(name)).toBe(false);
  });
});

describe("retained carrier attribution", () => {
  it("uses a later bounded statement after incidental copies of the quote", () => {
    const quote = "UPS tracking 1Z0000000000000001";
    const statement = {
      ...claim("1Z0000000000000001", "UPS").claim,
      evidence: { kind: "statement", quote },
    } as const;
    expect(retainedCarrierClaim(statement, `Not ${quote}\n${quote}`)).toBe(
      true,
    );
    expect(retainedCarrierClaim(statement, `Not ${quote}`)).toBe(false);
  });

  it("preserves competing prose that starts like a Delivery field", () => {
    expect(
      deliveryFieldCodes({
        texts: ["Delivery: A1B\nDelivery: A1B Ground"],
      }).has("A1B"),
    ).toBe(false);
    expect(deliveryFieldCodes({ texts: ["Delivery: A1B"] }).has("A1B")).toBe(
      true,
    );
  });
});
