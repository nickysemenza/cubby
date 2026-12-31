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
import { sql, type SQL, type SQLWrapper } from "drizzle-orm";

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
// Both TypeScript (`carrierFamilyName`) and PostgreSQL (`carrierFamilyNameSql`)
// derive from these pattern strings; pinned by `golden-vectors/carrier-family.json`.
const CARRIER_FAMILY_PATTERNS = [
  [
    "FedEx",
    "^(?:fed ?ex(?:ground|smartpost|homedelivery)?|fedx|federal express|fdx[a-z]*)(?: |$)",
  ],
  ["UPS", "^(?:ups(?:ground|surepost)?|united parcel service)(?: |$)"],
  ["USPS", "^(?:usps|u ?s postal service|united states postal service)(?: |$)"],
  ["OnTrac", "^(?:on ?trac|laser ?ship)(?: |$)"],
  [
    "Amazon Shipping",
    "^(?:amazon ?(?:shipping|logistics)[a-z]*|swiship|amzl[a-z]*)(?: |$)",
  ],
  ["GOFO", "^(?:gofo(?:express)?|cirro[a-z]*)(?: |$)"],
  ["UniUni", "^uni ?(?:uni|express)(?: |$)"],
  ["DHL", "^dhl(?:gm|ecommerce|express)?(?: |$)"],
  ["SpeedX", "^speed ?x(?: |$)"],
  ["Veho", "^veho(?: |$)"],
  ["Better Trucks", "^better ?trucks(?: |$)"],
  ["Pitney Bowes", "^pitney(?: ?bowes)?(?: |$)"],
  ["GLS", "^gls(?: |$)"],
  ["SwiftX", "^swift ?x(?: |$)"],
  ["Yanwen", "^yan ?wen(?: |$)"],
] as const satisfies readonly (readonly [NonNullable<Carrier>, string])[];

const CARRIER_FAMILIES: readonly [NonNullable<Carrier>, RegExp][] =
  CARRIER_FAMILY_PATTERNS.map(([carrier, pattern]) => [
    carrier,
    new RegExp(pattern, "u"),
  ]);

const CARRIER_STRIP_CHARS_PATTERN = "[®™.,'()]";
const CARRIER_STRIP_CHARS_RE = new RegExp(CARRIER_STRIP_CHARS_PATTERN, "gu");
const CARRIER_SEPARATOR_PATTERN = "[^a-z0-9&]+";
const CARRIER_SEPARATOR_RE = new RegExp(CARRIER_SEPARATOR_PATTERN, "gu");

// Label wording a table or statement prints before the carrier name.
const CARRIER_LABEL_PATTERN =
  "^(?:(?:shipping |delivery )?carrier |(?:shipped|delivered|sent|dispatched) (?:via|with|by) |ships? (?:via|with) )";
const CARRIER_LABEL = new RegExp(CARRIER_LABEL_PATTERN, "u");

// Retail counters share a carrier's brand but never carry a parcel.
// After normalization only `[a-z0-9& ]` remain, so `(?:^|[^a-z0-9])` /
// `(?:[^a-z0-9]|$)` match word boundaries identically in JS and PostgreSQL.
const NOT_A_CARRIER_PATTERN =
  "(?:^|[^a-z0-9])(?:office|kinkos?|store|print)(?:[^a-z0-9]|$)";
const NOT_A_CARRIER = new RegExp(NOT_A_CARRIER_PATTERN, "u");

/**
 * The carrier family a literal carrier name spells, else null. Identity still
 * belongs to Vendors: this only names which canonical Vendor to look up when
 * the literal itself is not a known name or alias.
 */
export function carrierFamilyName(name: string): Carrier {
  const words = name
    .toLowerCase()
    .replace(CARRIER_STRIP_CHARS_RE, "")
    .replace(CARRIER_SEPARATOR_RE, " ")
    .trim()
    .replace(CARRIER_LABEL, "");
  if (!words || NOT_A_CARRIER.test(words)) return null;
  return (
    CARRIER_FAMILIES.find(([, pattern]) => pattern.test(words))?.[0] ?? null
  );
}

const sqlLiteral = (value: string) =>
  sql.raw(`'${value.replaceAll("'", "''")}'`);

/**
 * SQL twin of `carrierFamilyName`, derived from the same patterns and
 * exclusions. `OFFSET 0` keeps Postgres from repeating the cleanup per pattern.
 */
export function carrierFamilyNameSql(value: SQLWrapper): SQL<string | null> {
  const normalized = sql`regexp_replace(btrim(regexp_replace(regexp_replace(lower(${value}), ${sqlLiteral(CARRIER_STRIP_CHARS_PATTERN)}, '', 'g'), ${sqlLiteral(CARRIER_SEPARATOR_PATTERN)}, ' ', 'g'), ' '), ${sqlLiteral(CARRIER_LABEL_PATTERN)}, '')`;
  const cases = sql.join(
    CARRIER_FAMILY_PATTERNS.map(
      ([family, pattern]) =>
        sql`WHEN _cf.w ~ ${sqlLiteral(pattern)} THEN ${sqlLiteral(family)}`,
    ),
    sql` `,
  );
  return sql<
    string | null
  >`(SELECT CASE WHEN _cf.w IS NULL OR _cf.w = '' OR _cf.w ~ ${sqlLiteral(NOT_A_CARRIER_PATTERN)} THEN NULL ${cases} ELSE NULL END FROM (SELECT ${normalized} AS w OFFSET 0) _cf)`;
}
