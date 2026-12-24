import type { ParcelCarrierCode } from "@cubby/schemas/parcel";

import {
  carrierFamilyName,
  carrierFromNumber,
  normalizeTrackingNumber,
} from "~/domains/shipment/server/repo/carrier-recognition";

/** Parcel codes Cubby may register; Amazon Logistics is pull-only. */
export type RegistrableParcelCarrierCode = Exclude<ParcelCarrierCode, "amzlus">;

type CarrierFamily = NonNullable<ReturnType<typeof carrierFamilyName>>;

const FAMILY_CODES: Record<CarrierFamily, ParcelCarrierCode | null> = {
  USPS: "usps",
  UPS: "ups",
  FedEx: "fedex",
  DHL: "dhl",
  GOFO: "gofous",
  UniUni: "uniuni",
  SpeedX: "speedx",
  OnTrac: "ont",
  Veho: "veho",
  "Better Trucks": "bettert",
  GLS: "gso",
  "Pitney Bowes": "pbi",
  "Amazon Shipping": "swiship",
  SwiftX: null,
  Yanwen: "yanwen",
};

/** Service wording that picks a sibling Parcel code inside one carrier family. */
const SUBFAMILY_CODES: readonly [RegExp, ParcelCarrierCode][] = [
  [/\bmail ?innovations\b|^upsmi\b/u, "upsmi"],
  [/\bdhl ?(?:e-?commerce|global ?mail|gm)\b|^dhlgm\b/u, "dhlgm"],
  [/\blaser ?ship\b/u, "laser"],
  [/\bcirro\b/u, "cirro"],
  [/\bamazon ?logistics\b|^amzl/u, "amzlus"],
  [/\bali ?express\b|\bcainiao\b/u, "aliex"],
];

const AMAZON_LOGISTICS_NUMBER = /^TBA\d{9,}$/u;

/**
 * The Parcel `carrier_code` for a Cubby carrier name and tracking number, or
 * null when Parcel has no code Cubby recognizes. Amazon Logistics (`TBA…`)
 * maps to `amzlus`, which Parcel only reads.
 */
export function parcelCarrierCodeFor(input: {
  carrierName: string | null;
  trackingNumber: string | null;
}): ParcelCarrierCode | null {
  const number = input.trackingNumber
    ? normalizeTrackingNumber(input.trackingNumber)
    : null;
  if (number && AMAZON_LOGISTICS_NUMBER.test(number)) return "amzlus";
  const name = input.carrierName?.trim().toLowerCase() ?? "";
  if (name) {
    const sub = SUBFAMILY_CODES.find(([pattern]) => pattern.test(name));
    if (sub) return sub[1];
    const family = carrierFamilyName(input.carrierName!);
    if (family) return FAMILY_CODES[family];
  }
  const proven = number ? carrierFromNumber(number) : null;
  return proven ? FAMILY_CODES[proven] : null;
}

/**
 * The code to register a Shipment under with `add-delivery`, or null when it
 * must not be added: unknown carriers, and Amazon Logistics, which Parcel
 * rejects with HTTP 400 (spending the day's add quota) and syncs from the
 * member's own Amazon login instead.
 */
export function registrableParcelCarrierCode(input: {
  carrierName: string | null;
  trackingNumber: string | null;
}): RegistrableParcelCarrierCode | null {
  const code = parcelCarrierCodeFor(input);
  return code === null || code === "amzlus" ? null : code;
}

/** Human-readable reason when a Shipment cannot be registered in Parcel. */
export function unsupportedParcelCarrierReason(input: {
  carrierName: string | null;
  trackingNumber: string | null;
}): string {
  if (parcelCarrierCodeFor(input) === "amzlus")
    return "Amazon Logistics is synced from Parcel's Amazon login, not registered.";
  const number = input.trackingNumber
    ? normalizeTrackingNumber(input.trackingNumber)
    : null;
  const recognized =
    (input.carrierName ? carrierFamilyName(input.carrierName) : null) ??
    (number ? carrierFromNumber(number) : null);
  return recognized
    ? `Parcel does not support ${recognized}.`
    : "No registrable carrier is recognized for this number.";
}
