import { describe, expect, it } from "vitest";

import { carrierFamilyName } from "./carrier-recognition";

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
