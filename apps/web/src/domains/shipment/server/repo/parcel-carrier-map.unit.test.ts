import { expect, it } from "vite-plus/test";

import {
  parcelCarrierCodeFor,
  registrableParcelCarrierCode,
  unsupportedParcelCarrierReason,
} from "./parcel-carrier-map";

const code = (
  carrierName: string | null,
  trackingNumber: string | null = null,
) => parcelCarrierCodeFor({ carrierName, trackingNumber });

it("maps Cubby carrier names to Parcel carrier codes", () => {
  expect(code("USPS")).toBe("usps");
  expect(code("United States Postal Service")).toBe("usps");
  expect(code("UPS Ground")).toBe("ups");
  expect(code("UPS Mail Innovations")).toBe("upsmi");
  expect(code("FedEx Home Delivery")).toBe("fedex");
  expect(code("DHL Express")).toBe("dhl");
  expect(code("DHL eCommerce")).toBe("dhlgm");
  expect(code("GOFO Express")).toBe("gofous");
  expect(code("CIRRO")).toBe("cirro");
  expect(code("UniUni")).toBe("uniuni");
  expect(code("SpeedX")).toBe("speedx");
  expect(code("OnTrac")).toBe("ont");
  expect(code("LaserShip")).toBe("laser");
  expect(code("Veho")).toBe("veho");
  expect(code("Better Trucks")).toBe("bettert");
  expect(code("GLS")).toBe("gso");
  expect(code("Pitney Bowes")).toBe("pbi");
  expect(code("AliExpress Standard Shipping")).toBe("aliex");
  expect(code("YANWEN")).toBe("yanwen");
  expect(code("Amazon Shipping")).toBe("swiship");
  expect(code("Amazon Logistics")).toBe("amzlus");
});

it("falls back to the carrier a tracking number's own format proves", () => {
  expect(code(null, "1Z999AA10123456784")).toBe("ups");
  expect(code(null, "YWE00000000000001")).toBe("yanwen");
  expect(code("Unknown Courier", "TBA000000000001")).toBe("amzlus");
  expect(code("Some Local Courier")).toBeNull();
  expect(code(null)).toBeNull();
});

it("never registers Amazon Logistics or unknown carriers", () => {
  expect(
    registrableParcelCarrierCode({
      carrierName: "Amazon Logistics",
      trackingNumber: null,
    }),
  ).toBeNull();
  expect(
    registrableParcelCarrierCode({
      carrierName: null,
      trackingNumber: "TBA000000000001",
    }),
  ).toBeNull();
  expect(
    registrableParcelCarrierCode({
      carrierName: "Some Local Courier",
      trackingNumber: "SYNTH0001",
    }),
  ).toBeNull();
  expect(
    registrableParcelCarrierCode({
      carrierName: "UPS",
      trackingNumber: "1Z999AA10123456784",
    }),
  ).toBe("ups");
  expect(
    registrableParcelCarrierCode({
      carrierName: null,
      trackingNumber: "SWX000000000000000001",
    }),
  ).toBeNull();
  expect(
    unsupportedParcelCarrierReason({
      carrierName: null,
      trackingNumber: "SWX000000000000000001",
    }),
  ).toBe("Parcel does not support SwiftX.");
  expect(
    unsupportedParcelCarrierReason({
      carrierName: "Amazon Logistics",
      trackingNumber: null,
    }),
  ).toContain("Amazon Logistics");
});
