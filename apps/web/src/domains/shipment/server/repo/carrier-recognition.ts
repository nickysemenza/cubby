import type { EmailTrackingKeys } from "@cubby/schemas/email-fields";
import type { ShipmentTrackingPortalKind } from "@cubby/schemas/shipment-evidence";
import {
  ONTRAC_TRACKING_NUMBER_PATTERN,
  PREFIXED_CARRIER_TRACKING,
  SHIPMENT_TRACKING_GRAMMAR,
  USPS_INTERNATIONAL_TRACKING_PATTERN,
  USPS_TRACKING_NUMBER_PATTERN,
  UPS_TRACKING_NUMBER_PATTERN,
  normalizeShipmentTrackingNumber,
  shipmentTrackingIdentityNumber,
} from "@cubby/schemas/shipment-fields";

type Carrier = EmailTrackingKeys[number]["carrier"];

/** Names a pickup by the recipient, not the carrier's own pickup from the sender. */
export const RECIPIENT_PICKUP =
  /\b(?:picked up|collected) by (?:the |your )?(?:customer|recipient|addressee|consignee)\b/iu;

const UNAFFIRMED_RECIPIENT_PICKUP =
  /\b(?:not|never|be|being|until|unless|if|when|once|\w+n['’]t)\b[^.]{0,40}\b(?:picked up|collected) by\b/iu;

/**
 * The recipient collected the parcel from a counter or locker, which completes
 * its delivery. "Available for pickup" and negated wording do not.
 */
export const affirmsRecipientPickup = (text: string) =>
  RECIPIENT_PICKUP.test(text) && !UNAFFIRMED_RECIPIENT_PICKUP.test(text);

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
  "tracking_numbers",
  "qtctlabels1",
  "trackingnumber",
  "tracknumbers",
  "tlabels",
]);

export type CarrierHostEntry = {
  readonly carrier: NonNullable<Carrier>;
  readonly pattern: RegExp;
  readonly botHostile?: true;
  readonly portalKind?: Exclude<
    ShipmentTrackingPortalKind,
    "shopify_order_status"
  >;
};

// Public tracking hosts of each family. Amazon's own storefront is not a
// carrier host; only its parcel tracker and Swiship are.
export const CARRIER_HOSTS: readonly CarrierHostEntry[] = [
  { carrier: "UPS", pattern: /(?:^|\.)ups\.com$/u, botHostile: true },
  { carrier: "FedEx", pattern: /(?:^|\.)fedex\.com$/u, botHostile: true },
  {
    carrier: "USPS",
    pattern: /(?:^|\.)usps\.(?:com|gov)$/u,
    botHostile: true,
  },
  {
    carrier: "OnTrac",
    pattern: /(?:^|\.)(?:ontrac|lasership)\.com$/u,
    portalKind: "ontrac",
  },
  {
    carrier: "Amazon Shipping",
    pattern: /(?:^|\.)swiship\.com$|^track\.amazon\.com$/u,
    portalKind: "swiship",
  },
  {
    carrier: "GOFO",
    pattern: /(?:^|\.)(?:cirrotrack|gofoexpress|gofo)\.com$/u,
    portalKind: "cirro",
  },
  {
    carrier: "UniUni",
    pattern: /(?:^|\.)uniuni\.(?:com|ca)$/u,
    portalKind: "uniuni",
  },
  {
    carrier: "DHL",
    pattern:
      /(?:^|\.)dhl\.(?:com|de)$|(?:^|\.)dhlglobalmail\.com$|(?:^|\.)dhlecommerce\.com$/u,
  },
  { carrier: "SpeedX", pattern: /(?:^|\.)speedx\.io$/u },
  { carrier: "Veho", pattern: /(?:^|\.)(?:shipveho|veho)\.com$/u },
  { carrier: "Better Trucks", pattern: /(?:^|\.)bettertrucks\.com$/u },
  { carrier: "Pitney Bowes", pattern: /(?:^|\.)(?:pitneybowes|pb)\.com$/u },
  { carrier: "GLS", pattern: /(?:^|\.)gls-(?:us\.com|group\.eu|group\.com)$/u },
  { carrier: "SwiftX", pattern: /(?:^|\.)swiftx-express\.com$/u },
];

export function carrierFromHost(href: string): Carrier {
  try {
    const host = new URL(href).hostname.toLowerCase();
    return (
      CARRIER_HOSTS.find((entry) => entry.pattern.test(host))?.carrier ?? null
    );
  } catch {
    // SILENT: an unparseable link names no carrier.
  }
  return null;
}

const PREFIXED = PREFIXED_CARRIER_TRACKING.map((format) => ({
  ...format,
  exact: new RegExp(`^${format.pattern}$`, "u"),
}));

/** A carrier the number's own format proves, else null. */
export function carrierFromNumber(number: string): Carrier {
  if (UPS_NUMBER.test(number)) return "UPS";
  if (USPS_NUMBER.test(number) || USPS_INTERNATIONAL.test(number))
    return "USPS";
  if (ONTRAC_NUMBER.test(number)) return "OnTrac";
  return (
    PREFIXED.find((format) => !format.contextual && format.exact.test(number))
      ?.carrier ?? null
  );
}

const FEDEX_LENGTHS = new Set<number>(SHIPMENT_TRACKING_GRAMMAR.fedex.lengths);
const FEDEX_NAMED = /\bfed ?ex\b|\bfederal express\b/iu;

/**
 * A carrier the number proves once its surrounding text names that carrier:
 * an all-digit 12/15/20/22-character FedEx number, or a short-prefix format
 * whose carrier is named nearby.
 */
export function carrierFromNumberInContext(
  number: string,
  context: string,
): Carrier {
  const known = carrierFromNumber(number);
  if (known) return known;
  if (/^\d+$/u.test(number) && FEDEX_LENGTHS.has(number.length))
    return FEDEX_NAMED.test(context) ? "FedEx" : null;
  return (
    PREFIXED.find(
      (format) => format.contextual?.test(context) && format.exact.test(number),
    )?.carrier ?? null
  );
}

/** Prefixed tracking numbers printed in text, with the carrier each proves. */
export function prefixedTrackingInText(
  text: string,
): { number: string; carrier: NonNullable<Carrier> }[] {
  const found: { number: string; carrier: NonNullable<Carrier> }[] = [];
  for (const format of PREFIXED) {
    if (format.contextual && !format.contextual.test(text)) continue;
    const pattern = new RegExp(
      `(?<![A-Za-z0-9])${format.pattern}(?![A-Za-z0-9])`,
      "gu",
    );
    for (const match of text.toUpperCase().matchAll(pattern))
      found.push({ number: match[0], carrier: format.carrier });
  }
  return found;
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

/** Parcel's own exact key for one Amazon box on one order. */
export const parcelAmazonPackageKey = (orderId: string, shipmentId: string) =>
  `amazon:${orderId}:${shipmentId}`;

/** The one bounded vendor route known to name a parcel: Amazon's package tracker
 * identifies it by order, shipment and package index, directly or through its own
 * redirect. An Amazon shipment can span parcels, so the index is required.
 */
export function vendorPackageLink(href: string) {
  const link = amazonLink(href);
  const redirect =
    link?.pathname === "/gp/r.html" ? link.searchParams.getAll("U") : [];
  const url =
    redirect.length === 1 && redirect[0] ? amazonLink(redirect[0]) : link;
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
  [
    "FedEx",
    /^(?:fed ?ex(?:ground|smartpost|homedelivery)?|fedx|federal express|fdx[a-z]*)(?: |$)/u,
  ],
  ["UPS", /^(?:ups(?:ground|surepost)?|united parcel service)(?: |$)/u],
  [
    "USPS",
    /^(?:usps|u ?s postal service|united states postal service)(?: |$)/u,
  ],
  ["OnTrac", /^(?:on ?trac|laser ?ship)(?: |$)/u],
  [
    "Amazon Shipping",
    /^(?:amazon ?(?:shipping|logistics)[a-z]*|swiship|amzl[a-z]*)(?: |$)/u,
  ],
  ["GOFO", /^(?:gofo(?:express)?|cirro[a-z]*)(?: |$)/u],
  ["UniUni", /^uni ?(?:uni|express)(?: |$)/u],
  ["DHL", /^dhl(?:gm|ecommerce|express)?(?: |$)/u],
  ["SpeedX", /^speed ?x(?: |$)/u],
  ["Veho", /^veho(?: |$)/u],
  ["Better Trucks", /^better ?trucks(?: |$)/u],
  ["Pitney Bowes", /^pitney(?: ?bowes)?(?: |$)/u],
  ["GLS", /^gls(?: |$)/u],
  ["SwiftX", /^swift ?x(?: |$)/u],
  ["Yanwen", /^yan ?wen(?: |$)/u],
];
// Label wording a table or statement prints before the carrier name.
const CARRIER_LABEL =
  /^(?:(?:shipping |delivery )?carrier |(?:shipped|delivered|sent|dispatched) (?:via|with|by) |ships? (?:via|with) )/u;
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
    .trim()
    .replace(CARRIER_LABEL, "");
  if (!words || NOT_A_CARRIER.test(words)) return null;
  return (
    CARRIER_FAMILIES.find(([, pattern]) => pattern.test(words))?.[0] ?? null
  );
}
