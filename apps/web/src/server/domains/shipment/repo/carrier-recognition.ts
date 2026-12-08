import type { EmailTrackingKeys } from "@cubby/schemas/email-fields";
import {
  ONTRAC_TRACKING_NUMBER_PATTERN,
  SHIPMENT_TRACKING_GRAMMAR,
  USPS_INTERNATIONAL_TRACKING_PATTERN,
  USPS_TRACKING_NUMBER_PATTERN,
  UPS_TRACKING_NUMBER_PATTERN,
  normalizeShipmentTrackingNumber,
  shipmentTrackingIdentityNumber,
} from "@cubby/schemas/shipment-fields";

type Carrier = EmailTrackingKeys[number]["carrier"];

export const normalizeTrackingNumber = normalizeShipmentTrackingNumber;

const UPS_NUMBER = UPS_TRACKING_NUMBER_PATTERN;
export const USPS_NUMBER = USPS_TRACKING_NUMBER_PATTERN;
/** A USPS routing barcode carries a ZIP in front of the package identity. */
export const trackingIdentityNumber = shipmentTrackingIdentityNumber;

const USPS_INTERNATIONAL = USPS_INTERNATIONAL_TRACKING_PATTERN;
// OnTrac prints C or D followed by 14 digits.
const ONTRAC_NUMBER = ONTRAC_TRACKING_NUMBER_PATTERN;
export const TRACKING_TOKEN = new RegExp(
  "^[" +
    SHIPMENT_TRACKING_GRAMMAR.token.characters +
    "]{" +
    SHIPMENT_TRACKING_GRAMMAR.token.minLength +
    "," +
    SHIPMENT_TRACKING_GRAMMAR.token.maxLength +
    "}$",
  "u",
);
export const TRACKING_PARAMS = new Set([
  "trknbr",
  "tracknum",
  "tracknums",
  "tracking_number",
  "trackingnumber",
  "tracknumbers",
  "tlabels",
]);

export function carrierFromHost(href: string): Carrier {
  try {
    const host = new URL(href).hostname.toLowerCase();
    if (/(?:^|\.)ups\.com$/u.test(host)) return "UPS";
    if (/(?:^|\.)fedex\.com$/u.test(host)) return "FedEx";
    if (/(?:^|\.)usps\.(?:com|gov)$/u.test(host)) return "USPS";
    if (/(?:^|\.)ontrac\.com$/u.test(host)) return "OnTrac";
  } catch {
    // SILENT: an unparseable link names no carrier.
  }
  return null;
}

/** A carrier the number's own format proves, else null. */
export function carrierFromNumber(number: string): Carrier {
  if (UPS_NUMBER.test(number)) return "UPS";
  if (USPS_NUMBER.test(number) || USPS_INTERNATIONAL.test(number))
    return "USPS";
  if (ONTRAC_NUMBER.test(number)) return "OnTrac";
  return null;
}

const amazonLink = (href: string) => {
  const url = URL.canParse(href) ? new URL(href) : null;
  return url?.protocol === "https:" &&
    !url.username &&
    !url.password &&
    !url.port &&
    /^(?:www\.)?amazon\.com$/.test(url.hostname)
    ? url
    : null;
};

/** The one bounded vendor route known to name a parcel: Amazon's package tracker
 * identifies it by order, shipment and package index, directly or through its own
 * redirect. An Amazon shipment can span parcels, so the index is required.
 */
export function vendorPackageLink(href: string) {
  const link = amazonLink(href);
  const redirect =
    link?.pathname === "/gp/r.html" ? link.searchParams.getAll("U") : [];
  const url = redirect[0] && !redirect[1] ? amazonLink(redirect[0]) : link;
  if (!url || !/^\/progress-tracker\/package(?:\/|$)/.test(url.pathname))
    return null;
  const [order, shipmentId, index] = [
    "orderId",
    "shipmentId",
    "packageIndex",
  ].map((name) => {
    const values = url.searchParams.getAll(name);
    return values.length === 1 ? values[0] : undefined;
  });
  return order && shipmentId && index && /^\d+$/.test(index)
    ? { order, shipmentId, index }
    : null;
}

// Importer spellings and service labels of one carrier family: legal names,
// service tiers (SmartPost, Ground Economy, SurePost) and terse manifest codes.
const CARRIER_FAMILIES: readonly [NonNullable<Carrier>, RegExp][] = [
  ["FedEx", /^(?:fed ?ex|fedx|federal express|fdx[a-z]*)(?: |$)/u],
  ["UPS", /^(?:ups|united parcel service)(?: |$)/u],
  [
    "USPS",
    /^(?:usps|u ?s postal service|united states postal service)(?: |$)/u,
  ],
  ["OnTrac", /^on ?trac(?: |$)/u],
];
// Retail counters share a carrier's brand but never carry a parcel.
const NOT_A_CARRIER = /\b(?:office|kinkos?|store|print)\b/u;

/**
 * The carrier family a literal carrier name spells, else null. Identity still
 * belongs to Vendors: this only names which canonical Vendor to look up when
 * the literal itself is not a known name or alias.
 */
export function carrierFamilyName(name: string): Carrier {
  const words = name
    .toLowerCase()
    .replace(/[®™.,'()]/gu, "")
    .replace(/[^a-z0-9&]+/gu, " ")
    .trim();
  if (!words || NOT_A_CARRIER.test(words)) return null;
  return (
    CARRIER_FAMILIES.find(([, pattern]) => pattern.test(words))?.[0] ?? null
  );
}
