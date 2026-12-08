import { describe, expect, it } from "vitest";

import { readsAsCarrierName } from "./carrier-evidence";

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
