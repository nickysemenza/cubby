import { describe, expect, it } from "vite-plus/test";

import {
  carrierFamilyName,
  carrierFromHost,
  carrierFromNumber,
  carrierFromNumberInContext,
  prefixedTrackingInText,
} from "./carrier-recognition";
import { trackingPortalKind } from "./tracking-portals";

describe("carrierFamilyName", () => {
  it.each([
    ["FedEx", "FedEx"],
    ["FEDEX CORPORATION", "FedEx"],
    ["FEDEX SMARTPOST", "FedEx"],
    ["FedEx Ground Economy", "FedEx"],
    ["FDXGND", "FedEx"],
    ["FedX ground", "FedEx"],
    ["Federal Express", "FedEx"],
    ["Fed Ex Home Delivery", "FedEx"],
    ["UPS SurePost", "UPS"],
    ["United Parcel Service", "UPS"],
    ["U.S. Postal Service", "USPS"],
    ["USPS Priority Mail", "USPS"],
    ["OnTrac", "OnTrac"],
    ["LaserShip", "OnTrac"],
    ["Amazon Shipping", "Amazon Shipping"],
    ["Carrier: GOFO Express", "GOFO"],
    ["Shipped via UniUni", "UniUni"],
    ["DHL eCommerce", "DHL"],
    ["Veho", "Veho"],
    ["AmazonShipping", "Amazon Shipping"],
    ["Amazon Shipping US", "Amazon Shipping"],
    ["Amazon Logistics", "Amazon Shipping"],
    ["AMZL", "Amazon Shipping"],
    ["Swiship", "Amazon Shipping"],
    ["GOFO Express", "GOFO"],
    ["Cirro", "GOFO"],
    ["Cirro E-Commerce", "GOFO"],
    ["GOFO (formerly Cirro)", "GOFO"],
    ["FedEx Ground", "FedEx"],
    ["FedEx Home Delivery", "FedEx"],
    ["FedEx SmartPost", "FedEx"],
    ["UPS Ground", "UPS"],
    ["UPS SurePost", "UPS"],
    ["OnTrac", "OnTrac"],
    ["DHL Express", "DHL"],
    ["DHLGM", "DHL"],
    ["UniUni", "UniUni"],
    ["Uni Express", "UniUni"],
    ["SwiftX", "SwiftX"],
    ["Swift X", "SwiftX"],
    ["YANWEN", "Yanwen"],
    ["Yanwen Express", "Yanwen"],
  ])("resolves %s to %s", (name, family) => {
    expect(carrierFamilyName(name)).toBe(family);
  });

  it.each([
    "FedEx Office",
    "The UPS Store",
    "UPS Store",
    "Synthetic Courier Alpha",
    "Fedexample Logistics",
    "Upstate Freight",
    "",
  ])("leaves %s unresolved", (name) => {
    expect(carrierFamilyName(name)).toBeNull();
  });
});

describe("tracking number formats", () => {
  // Synthetic numbers shaped like each carrier's format.
  it.each([
    ["TBA123456789012", "Amazon Shipping"],
    ["1LS123456789012", "OnTrac"],
    ["GFUS01234567890", "GOFO"],
    ["GFUS012345678901", "GOFO"],
    ["GFUS01234567890123456", "GOFO"],
    ["UUS0123456789012345", "UniUni"],
    ["GM1234567890123456", "DHL"],
    ["SWX000000000000000001", "SwiftX"],
    ["YWE00000000000001", "Yanwen"],
  ])("recognizes %s as %s", (number, carrier) => {
    expect(carrierFromNumber(number)).toBe(carrier);
  });

  it("proves GOFO from a GFUS number whatever carrier is recorded", () => {
    expect(carrierFromNumberInContext("GFUS012345678901", "")).toBe("GOFO");
    expect(carrierFamilyName("GOFO (formerly Cirro)")).toBe(
      carrierFromNumber("GFUS012345678901"),
    );
  });

  it("gates all-digit FedEx numbers on the carrier being named", () => {
    expect(carrierFromNumber("123456789012")).toBeNull();
    expect(
      carrierFromNumberInContext("123456789012", "Shipped with FedEx"),
    ).toBe("FedEx");
    expect(
      carrierFromNumberInContext("123456789012", "Your order number"),
    ).toBeNull();
  });

  it("gates contextual prefixes on the carrier being named", () => {
    expect(carrierFromNumber("CR0123456789012")).toBeNull();
    expect(
      carrierFromNumberInContext("CR0123456789012", "Cirro tracking"),
    ).toBe("GOFO");
    expect(prefixedTrackingInText("Order CR0123456789012 shipped")).toEqual([]);
  });

  it("finds prefixed numbers in printed text", () => {
    expect(
      prefixedTrackingInText("Tracking: tba123456789012 (Amazon Shipping)"),
    ).toEqual([{ number: "TBA123456789012", carrier: "Amazon Shipping" }]);
  });

  it.each([
    ["https://track.amazon.com/tracking/TBA123456789012", "Amazon Shipping"],
    ["https://www.lasership.com/track/1LS123456789012", "OnTrac"],
    ["https://www.uniuni.com/tracking/#tracking-detail", "UniUni"],
    ["https://www.gofo.com/track?no=GFUS012345678901", "GOFO"],
    ["https://cirrotrack.com/track/GFUS012345678901", "GOFO"],
    ["https://swiftx-express.com/track/SWX000000000000000001", "SwiftX"],
    ["https://example.com/track", null],
  ])("reads the carrier of %s", (href, carrier) => {
    expect(carrierFromHost(href)).toBe(carrier);
  });

  it.each([
    ["https://www.ups.com/track?tracknum=1Z999AA10123456789", null],
    ["https://www.fedex.com/fedextrack/?trknbr=123456789012", null],
    ["https://tools.usps.com/go/TrackConfirmAction", null],
    ["https://cirrotrack.com/track/GFUS012345678901", "cirro"],
    ["https://track.amazon.com/tracking/TBA123456789012", "swiship"],
    ["https://www.lasership.com/track/1LS123456789012", "ontrac"],
    ["https://www.uniuni.com/tracking/#tracking-detail", "uniuni"],
    ["https://tracking.narvar.com/shop/tracking", "narvar"],
  ])("derives tracking portal eligibility for %s", (href, portalKind) => {
    expect(trackingPortalKind(href)).toBe(portalKind);
  });
});
