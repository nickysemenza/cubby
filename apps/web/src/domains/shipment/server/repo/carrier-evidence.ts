import type { ShipmentId, ShortcodeFor } from "@cubby/schemas/identifiers";
import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import type { MailReadContent } from "@cubby/schemas/mailbox-research";
import { parcelCarrierName } from "@cubby/schemas/parcel";
import type {
  ExtractedCaptureEvidence,
  RetainedShipmentEvidence,
  ShipmentCarrierClaim,
} from "@cubby/schemas/shipment-evidence";
import {
  SHIPMENT_IDENTITY_PERIOD_DAYS,
  type ShipmentCarrierFamily,
  USPS_INTERNATIONAL_TRACKING_PATTERN,
} from "@cubby/schemas/shipment-fields";
import { and, eq, sql } from "drizzle-orm";
import { groupBy } from "es-toolkit";
import { z } from "zod";

import { ORDER_SOURCE_DESCRIPTORS } from "~/domains/purchase-money/server/policy/order-source-descriptors";
import { extractEmailCaptureEvidence } from "~/domains/shipment/server/repo/capture-content-storage";
import {
  carrierFamilyName,
  carrierFromHost,
  carrierFromNumber,
  carrierFromNumberInContext,
  normalizeTrackingNumber,
  trackingIdentityNumber,
  USPS_NUMBER,
} from "~/domains/shipment/server/repo/carrier-recognition";
import {
  shipmentEventDaySql,
  shipmentIdentityWindowSql,
  shipmentTrackingKeySql,
} from "~/domains/shipment/server/repo/shipment-identity-sql";
import { vendorNamedSql } from "~/domains/vendor/server/repo/vendor-name-match";
import type { Database } from "~/server/db/database";
import { escapeLike, notDeleted } from "~/server/db/helpers/predicates";
import { uuidArrayParam } from "~/server/db/helpers/query";
import { requestedRows } from "~/server/db/helpers/requested";
import { repositoryQueries as getDb } from "~/server/db/repository-access.boundary";
import {
  vendor,
  shipmentSourceCapture,
  shipmentSourcePackage,
  shipmentObservation,
  shipmentObservationCapture,
} from "~/server/db/retained-tables";
import { htmlWasm } from "~/server/wasm-html";

const intermediaryName =
  /^(?:mail boxes etc|mbe|shippo|shipstation|aftership)(?:\b|[.,])/i;

async function vendorNamed(db: Database, name: string) {
  const rows = await getDb(db)
    .select({
      id: vendor.id,
      shortcode: vendor.shortcode,
      name: vendor.name,
      aliases: vendor.aliases,
    })
    .from(vendor)
    .where(and(notDeleted(vendor), vendorNamedSql(name)));
  return rows.length === 1 ? rows[0] : undefined;
}

/**
 * Existing names and aliases own identity; service wording never creates another
 * Vendor. A literal that is no known name resolves through its carrier family
 * ("FEDEX SMARTPOST" → the Vendor named or aliased "FedEx"), so importers reuse
 * the canonical carrier. The literal stays on the evidence as service detail.
 */
export async function resolveCarrierName(db: Database, name: string | null) {
  const literal = name?.trim();
  if (!literal || intermediaryName.test(literal)) return null;
  const family = carrierFamilyName(literal);
  const row =
    (await vendorNamed(db, literal)) ??
    (family && family.toLowerCase() !== literal.toLowerCase()
      ? await vendorNamed(db, family)
      : undefined);
  return row
    ? { ...row, code: parseShortcodeFor("vendor", row.shortcode) }
    : null;
}

type ResolveCarrierName = (
  name: string | null,
) => ReturnType<typeof resolveCarrierName>;

/** {@link resolveCarrierName} reading each printed name once, for one batch of reads. */
export function carrierNameResolver(db: Database): ResolveCarrierName {
  const known = new Map<string, ReturnType<typeof resolveCarrierName>>();
  return (name) => {
    const literal = name?.trim() ?? "";
    let resolved = known.get(literal);
    if (!resolved) {
      resolved = resolveCarrierName(db, literal);
      known.set(literal, resolved);
    }
    return resolved;
  };
}

// Section-heading vocabulary, as in FedEx's "Tracking details" laid out above
// its "Tracking ID" label. A carrier name always carries some other word.
const headingWords = new Set([
  "a",
  "and",
  "delivered",
  "deliveries",
  "delivery",
  "detail",
  "details",
  "estimated",
  "expected",
  "for",
  "id",
  "info",
  "information",
  "label",
  "my",
  "number",
  "of",
  "order",
  "orders",
  "our",
  "out",
  "overview",
  "package",
  "packages",
  "parcel",
  "parcels",
  "progress",
  "reference",
  "scheduled",
  "ship",
  "shipment",
  "shipments",
  "shipped",
  "shipping",
  "status",
  "summary",
  "the",
  "track",
  "tracking",
  "update",
  "updates",
  "your",
]);

// An unresolved literal name stays conflict evidence, but dates, greetings, links
// and section headings laid out above a "Tracking" label are not a package attribution.
export const readsAsCarrierName = (name: string) => {
  const words = name.trim().split(/\s+/);
  return (
    /^\p{L}[\p{L}&.'®\s-]*$/u.test(name.trim()) &&
    words.length <= 4 &&
    !words.every((word) => {
      const bare = word.toLowerCase().replace(/[&.'®-]+$/u, "");
      return !bare || headingWords.has(bare);
    })
  );
};

const escapePattern = (value: string) =>
  value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const referencePattern = (value: string) =>
  `(?<![a-z0-9_-])${Array.from(normalizeTrackingNumber(value), escapePattern).join("\\s*")}(?![a-z0-9_-])`;

/** Label wording before a carrier name: "Carrier:", "Shipped via", a table "Carrier" heading. */
const CARRIER_ATTRIBUTION_LABEL =
  "(?:shipping\\s+|delivery\\s+)?carrier(?:\\s*:\\s*|\\s+)|(?:shipped|shipping|delivered|delivery|sent|dispatched)\\s+(?:via|with|by)\\s+";
const TRACKING_LABEL =
  "(?:tracking(?:\\s*(?:number|no\\.?|id))?\\s*[:#]?|trk\\s*#)";
const ATTRIBUTION_SEPARATOR = "[\\s;,.·:—|-]+";

const trackingThenCarrier = (reference: string, carrier: string) =>
  `^\\s*${TRACKING_LABEL}\\s*${reference}${ATTRIBUTION_SEPARATOR}(?:${CARRIER_ATTRIBUTION_LABEL})${carrier}\\s*[.;]?\\s*$`;

/** Verify positive package attribution, not just a brand and number in the same excerpt. */
export function retainedCarrierClaim(
  claim: ShipmentCarrierClaim,
  content: string,
) {
  if (
    claim.role !== "carrier" ||
    (claim.evidence.kind !== "statement" && claim.evidence.kind !== "label")
  )
    return false;
  const quote = claim.evidence.quote;
  if (
    quote.length > 500 ||
    !content.includes(quote) ||
    !new RegExp(
      `(?<![a-z0-9_-])${escapePattern(quote)}(?![a-z0-9_-])`,
      "i",
    ).test(content)
  )
    return false;
  // A URL supplies no attribution by itself, even when submitted as a statement/label.
  const reference = referencePattern(claim.trackingNumber);
  // A selected excerpt cannot clip the negation from its enclosing source statement.
  const offset = content.indexOf(quote);
  const lineStart = content.lastIndexOf("\n", offset - 1) + 1;
  const after = content.indexOf("\n", offset + quote.length);
  const context = content.slice(
    lineStart,
    after === -1 ? content.length : after,
  );
  if (context.length > 1500) return false;
  const attributionText = context
    .replace(/https?:\/\/\S+/gi, "")
    .replace(new RegExp(reference, "gi"), "")
    // A rebrand note ("GOFO (formerly Cirro)") names the same carrier.
    .replace(/\(\s*(?:formerly|previously)\b[^)]{0,60}\)/gi, "");
  if (
    /\b(?:not|never|neither|wrong|incorrect|example|sample|instead|except|formerly|previously)\b/i.test(
      attributionText,
    )
  )
    return false;
  const name = escapePattern(claim.carrierName).replaceAll(/\s+/g, "\\s+");
  const service = claim.service
    ? `(?:\\s+${escapePattern(claim.service).replaceAll(/\s+/g, "\\s+")})?`
    : "";
  const carrier = `(?<![a-z0-9_-])${name}${service}(?![a-z0-9_-])`;
  const tracking = `${TRACKING_LABEL}\\s*${reference}`;
  // Only complete, bounded attribution statements authorize writes. A clipped
  // quote such as "UPS tracking …" inside "Maybe UPS tracking …" is not proof.
  const separator = ATTRIBUTION_SEPARATOR;
  const attribution = `(?:${CARRIER_ATTRIBUTION_LABEL})?${carrier}`;
  const rebrand = "(?:\\s*\\(\\s*(?:formerly|previously)\\b[^)]{0,60}\\))?";
  if (
    new RegExp(
      `^\\s*${attribution}${rebrand}${separator}${tracking}\\s*[.;]?\\s*$`,
      "i",
    ).test(context) ||
    new RegExp(trackingThenCarrier(reference, carrier), "i").test(context)
  )
    return true;
  // A table or card lays a known carrier family's name directly above or beside
  // its number ("FedEx Ground" / "552726344800"). Only a recognized family
  // name may stand without a tracking label; arbitrary words never do.
  return (
    carrierFamilyName(claim.carrierName) !== null &&
    new RegExp(
      `^\\s*${attribution}${rebrand}${separator}${reference}\\s*[.;]?\\s*$`,
      "i",
    ).test(context)
  );
}

type StructuredCarrier = { carrierName: string; trackingNumber: string };
type CarrierSourceEvidence = Pick<MailReadContent, "links"> & {
  structured?: StructuredCarrier;
  texts: readonly string[];
};

const deliveryLabel =
  /(?<![\p{L}\p{N}_-])(?:Delivery|DELIVERY|delivery)\s*:\s*([A-Z0-9]{2,6})/u
    .source;
// Compaction can collapse lines, so a field already found elsewhere may run into later text.
const deliveryMention = new RegExp(
  `${deliveryLabel}(?![\\p{L}\\p{N}_-])`,
  "gu",
);
// The value ends at its line, a separator, a table column or the next labeled field.
// Any other trailing word, as in "ZQX Ground", may be carrier wording.
const deliveryFieldEnd =
  /^(?:[^\S\n]*(?:\n|$|[;,.|·\t])|\s+(?:(?:tracking|order)(?:\s*(?:number|no\.?|id))?\s*[:#]|trk\s*#|(?:carrier|status)\s*:))/i;

/** Codes a source prints only as a "Delivery:" field value. A merchant can print one
 * code beside parcels of different carriers, so it names no carrier and must never
 * be aliased to one. Any other mention leaves the code to ordinary attribution.
 */
export function deliveryFieldCodes(
  source: Pick<CarrierSourceEvidence, "texts">,
): ReadonlySet<string> {
  const prose = source.texts.map((text) =>
    text.replace(/https?:\/\/\S+/gi, " "),
  );
  const remainder = prose.map((text) => text.replace(deliveryMention, " "));
  return new Set(
    prose
      .flatMap((text) =>
        [...text.matchAll(deliveryMention)].flatMap((match) =>
          match[1] &&
          deliveryFieldEnd.test(text.slice(match.index + match[0].length))
            ? [match[1]]
            : [],
        ),
      )
      .filter(
        (code) =>
          !remainder.some((text) =>
            new RegExp(
              `(?<![\\p{L}\\p{N}_-])${code}(?![\\p{L}\\p{N}_-])`,
              "iu",
            ).test(text),
          ),
      ),
  );
}

/** Clear an extracted carrier hint, including a stale Vendor reference, when it only
 * restates a delivery-field code. Unrelated hints and unknown literals stay as submitted.
 */
export async function withoutDeliveryFieldCarrier<
  H extends {
    carrierId: ShortcodeFor<"vendor"> | null;
    carrierName: string | null;
  },
>(db: Database, hint: H, codes: ReadonlySet<string>): Promise<H> {
  if (!codes.size) return hint;
  const [named] = hint.carrierId
    ? await getDb(db)
        .select({ name: vendor.name, aliases: vendor.aliases })
        .from(vendor)
        .where(eq(vendor.shortcode, hint.carrierId))
    : [];
  return [hint.carrierName, named?.name, ...(named?.aliases ?? [])].some(
    (name) => name && codes.has(name.trim().toUpperCase()),
  )
    ? { ...hint, carrierId: null, carrierName: null }
    : hint;
}

export async function assessCarrierPacket(
  db: Database,
  packet: Pick<
    RetainedShipmentEvidence,
    "trackingNumber" | "extraTrackingNumbers" | "carrierClaims"
  >,
  source: CarrierSourceEvidence,
  knownDeliveryCodes?: ReadonlySet<string>,
  resolveName: ResolveCarrierName = (name) => resolveCarrierName(db, name),
) {
  const references = new Set(
    [
      packet.trackingNumber,
      ...packet.extraTrackingNumbers.map((ref) => ref.trackingNumber),
    ]
      .filter((number) => number !== null)
      .map(normalizeTrackingNumber),
  );
  const hints = packet.carrierClaims ?? [];
  const deliveryCodes = knownDeliveryCodes ?? deliveryFieldCodes(source);
  const claims = [
    ...hints,
    ...sourceCarrierClaims(source, [...references]).filter(
      (claim) =>
        !hints.some(
          (hint) =>
            hint.role === "intermediary" &&
            hint.carrierName.toLowerCase() === claim.carrierName.toLowerCase(),
        ),
    ),
  ];
  const explicit: {
    claim: ShipmentCarrierClaim;
    carrier: Awaited<ReturnType<typeof resolveCarrierName>>;
  }[] = [];
  if (
    source.structured &&
    references.has(normalizeTrackingNumber(source.structured.trackingNumber))
  ) {
    explicit.push({
      claim: {
        ...source.structured,
        role: "carrier",
        service: null,
        evidence: { kind: "label", quote: source.structured.carrierName },
      },
      carrier: await resolveName(source.structured.carrierName),
    });
  }
  for (const claim of claims) {
    if (
      claim.role !== "carrier" ||
      !references.has(normalizeTrackingNumber(claim.trackingNumber)) ||
      (claim.evidence.kind !== "link" &&
        deliveryCodes.has(claim.carrierName.trim().toUpperCase()))
    )
      continue;
    const carrier = await resolveName(claim.carrierName);
    if (
      carrierFormatExcludes(
        [claim.carrierName, carrier?.name, ...(carrier?.aliases ?? [])],
        claim.trackingNumber,
      )
    )
      continue;
    if (claim.evidence.kind === "link") {
      const href = claim.evidence.href;
      if (!source.links.some((link) => link.href === href)) continue;
      const named = carrierTrackingLink(
        claim.evidence.href,
        claim.trackingNumber,
      );
      if (!named) continue;
      if (claim.carrierName !== named) {
        const linkCarrier = await resolveName(named);
        if (!linkCarrier || carrier?.id !== linkCarrier.id) continue;
      }
    } else {
      if (!source.texts.some((text) => retainedCarrierClaim(claim, text)))
        continue;
      if (
        (claim.evidence.kind === "statement" ||
          claim.evidence.kind === "label") &&
        [...references].some(
          (number) =>
            number !== normalizeTrackingNumber(claim.trackingNumber) &&
            normalizeTrackingNumber(
              claim.evidence.kind === "statement" ||
                claim.evidence.kind === "label"
                ? claim.evidence.quote
                : "",
            ).includes(number),
        )
      )
        continue;
    }
    explicit.push({ claim, carrier });
  }
  const forReference = (number: string | null) => {
    const matches = explicit.filter(
      ({ claim }) =>
        number !== null &&
        normalizeTrackingNumber(claim.trackingNumber) ===
          normalizeTrackingNumber(number),
    );
    const conflict = carrierClaimsConflict(matches);
    return {
      carrier: conflict
        ? null
        : (matches.find((match) => match.carrier)?.carrier ?? null),
      conflict,
    };
  };
  return {
    explicit,
    primary: forReference(packet.trackingNumber),
    forReference,
  };
}

const USPS_NAMES = new Set([
  "usps",
  "united states postal service",
  "u.s. postal service",
  "us postal service",
  "postal service",
]);
/** FedEx Express (12) and Ground (15) numbers; USPS issues neither length. */
const FEDEX_ONLY_NUMBER = /^(?:\d{12}|\d{15})$/u;

/**
 * True when a USPS attribution names a number USPS never issues. USPS
 * publishes every domestic and international format it prints, and FedEx
 * Ground Economy hands FedEx-numbered parcels to USPS for the last mile, so a
 * mail saying "delivered by USPS" beside a 12-digit FedEx number must not
 * make USPS the parcel's tracking carrier.
 */
export function carrierFormatExcludes(
  carrierNames: readonly (string | null | undefined)[],
  number: string,
): boolean {
  if (
    !carrierNames.some(
      (name) => name && USPS_NAMES.has(name.trim().toLowerCase()),
    )
  )
    return false;
  const normalized = normalizeTrackingNumber(number);
  return (
    FEDEX_ONLY_NUMBER.test(normalized) &&
    !USPS_NUMBER.test(normalized) &&
    !USPS_INTERNATIONAL_TRACKING_PATTERN.test(normalized)
  );
}

// Carrier identity and aliases remain Vendors. Only advisory published-format knowledge lives here.
const carrierFormatRules = [
  {
    name: "UPS",
    names: ["ups", "united parcel service"],
    source: "https://www.ups.com/us/en/support/tracking-support",
    matches: (number: string) =>
      /^(1Z[A-Z0-9]{16}|T\d{10}|\d{9}|\d{12})$/.test(number),
  },
  {
    name: "FedEx",
    names: ["fedex", "federal express", "fedex ground", "fedex ground economy"],
    source: "https://developer.fedex.com/api/en-us/catalog/ship/docs.html",
    matches: (number: string) => /^\d{12}$/.test(number),
  },
];

/** Advisory coverage only; matching a Vendor's name/aliases never establishes or excludes identity. */
export function carrierFormatEvidence(
  number: string,
  vendorNames: readonly string[] = [],
) {
  const names = new Set(vendorNames.map((name) => name.trim().toLowerCase()));
  const applicable = vendorNames.length
    ? carrierFormatRules.filter((rule) =>
        rule.names.some((name) => names.has(name)),
      )
    : carrierFormatRules;
  const matched = applicable.filter((rule) =>
    rule.matches(normalizeTrackingNumber(number)),
  );
  return {
    outcome:
      matched.length > 1
        ? "ambiguous_match"
        : matched.length === 1
          ? "documented_match"
          : "unsupported_format",
    carriers: matched.map((rule) => rule.name),
    sources: applicable.map((rule) => rule.source),
  };
}

/**
 * Unresolved literal names are evidence too; lack of a Vendor must not hide a
 * conflict. Claims compare by carrier family first, so two spellings of one
 * family ("AmazonShipping", "Amazon Logistics") or two Vendors aliased into it
 * never read as a handoff. A literal no family or Vendor resolves only counts
 * when the number's own format proves no carrier: beside a format-proven family
 * (TBA…, 1Z…, 9400…, 1LS…, UUS…) it is wording, not a rival carrier.
 */
export function carrierClaimsConflict(
  claims: Awaited<ReturnType<typeof assessCarrierPacket>>["explicit"],
) {
  const byReference = new Map<string, Set<string>>();
  const familyOf = ({
    claim,
    carrier,
  }: (typeof claims)[number]): string | null => {
    for (const name of carrier
      ? [carrier.name, ...carrier.aliases, claim.carrierName]
      : [claim.carrierName]) {
      const family = carrierFamilyName(name);
      if (family) return family;
    }
    return null;
  };
  for (const entry of claims) {
    const { claim, carrier } = entry;
    const number = normalizeTrackingNumber(claim.trackingNumber);
    const identities = byReference.get(number) ?? new Set<string>();
    byReference.set(number, identities);
    const family = familyOf(entry);
    if (family) {
      identities.add(`family:${family}`);
      continue;
    }
    if (carrier) {
      identities.add(carrier.id);
      continue;
    }
    const serviceClaim = claims.find(
      (other) =>
        other.carrier &&
        other.claim.service &&
        normalizeTrackingNumber(other.claim.trackingNumber) === number &&
        `${other.claim.carrierName} ${other.claim.service}`
          .trim()
          .toLowerCase() === claim.carrierName.trim().toLowerCase(),
    );
    if (serviceClaim?.carrier) {
      const serviceFamily = familyOf(serviceClaim);
      identities.add(
        serviceFamily ? `family:${serviceFamily}` : serviceClaim.carrier.id,
      );
      continue;
    }
    if (carrierFromNumber(number) !== null) continue;
    identities.add(`unresolved:${claim.carrierName.trim().toLowerCase()}`);
  }
  return [...byReference.values()].some((identities) => identities.size > 1);
}

/** Read links from the original Email or tracking page. A Packagetrackr page's
 * exact Prestige route also counts when its visible text repeats the reference.
 */
export function carrierCaptureEvidence(capture: {
  source: {
    kind: string;
    url?: string | null;
    content?: string | null;
    carrierName?: string | null;
    carrierCode?: string | null;
    trackingNumber?: string | null;
  };
  originalContent?: {
    bodyText?: string | null;
    bodyHtml?: string | null;
  } | null;
  extractedEvidence?: ExtractedCaptureEvidence | null;
}): CarrierSourceEvidence {
  if (
    capture.source.kind === "shop_order" &&
    !ORDER_SOURCE_DESCRIPTORS.shop_order.shipmentTrust.requiresEmbeddedLink
  ) {
    const { carrierName, trackingNumber } = capture.source;
    return {
      texts: [],
      links: [],
      ...(carrierName &&
        trackingNumber && { structured: { carrierName, trackingNumber } }),
    };
  }
  if (capture.source.kind === "carrier_api") {
    // The tracking API names its carrier by code; the provider's own pairing of
    // code and reference is the structured label, as Shop's carrier field is.
    const content = capture.source.content ?? "";
    const carrierName = capture.source.carrierCode
      ? parcelCarrierName(capture.source.carrierCode)
      : null;
    const { trackingNumber } = capture.source;
    return {
      texts: [content],
      links: [],
      ...(carrierName &&
        trackingNumber &&
        capture.source.carrierCode !== "amzlus" && {
          structured: { carrierName, trackingNumber },
        }),
    };
  }
  if (capture.source.kind !== "email") {
    const content = capture.source.content ?? "";
    const compact = htmlWasm.compact_email_html(content);
    const links: CarrierSourceEvidence["links"] =
      capture.source.kind === "tracking_page"
        ? compact.links.filter(({ href }) =>
            prestigeTrackingNumber(trackingUrl(href)),
          )
        : [];
    const href =
      capture.source.kind === "tracking_page" ? capture.source.url : null;
    const number = href ? prestigeTrackingNumber(trackingUrl(href)) : null;
    if (
      href &&
      number &&
      !links.some((link) => link.href === href) &&
      new RegExp(referencePattern(number), "i").test(
        compact.text.replace(/https?:\/\/\S+/gi, ""),
      )
    )
      links.push({ href, text: number });
    return {
      texts: [content, compact.text],
      links,
    };
  }
  if (capture.extractedEvidence) {
    return {
      texts: capture.extractedEvidence.texts,
      links: capture.extractedEvidence.links,
    };
  }
  const original = capture.originalContent;
  if (!original) return { texts: [], links: [] };
  const extracted = extractEmailCaptureEvidence(original);
  return {
    texts: extracted.texts,
    links: extracted.links,
  };
}

function trackingUrl(href: string): URL | null {
  let url: URL;
  try {
    url = new URL(href);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || url.username || url.password || url.port)
    return null;
  return url;
}

/** The aggregator route names both the dispatched carrier and its reference. */
function prestigeTrackingNumber(url: URL | null): string | null {
  if (!url || !/^(?:www\.)?packagetrackr\.com$/.test(url.hostname)) return null;
  return (
    /^\/track\/prestige\/(p[xi][0-9]{8})\/?$/iu
      .exec(url.pathname)?.[1]
      ?.toUpperCase() ?? null
  );
}

/** Bounded public tracking routes that identify a parcel and its carrier. */
function carrierTrackingLink(
  href: string,
  number: string,
):
  | ShipmentCarrierFamily
  | "Prestige"
  | "X Delivery"
  | "Roadrunner Transportation Systems"
  | null {
  const url = trackingUrl(href);
  if (!url) return null;
  const wanted = normalizeTrackingNumber(number);
  if (prestigeTrackingNumber(url) === wanted) return "Prestige";
  if (
    url.hostname === "track.xdelivery.ai" &&
    /^XLX[A-Z0-9]{14}$/.test(wanted) &&
    url.pathname === `/${wanted}`
  )
    return "X Delivery";
  if (
    url.hostname === "tools.rrts.com" &&
    url.pathname === "/LTLTrack/" &&
    /^\d{9}$/.test(wanted) &&
    url.searchParams.getAll("searchValues").length === 1 &&
    url.searchParams.get("searchValues") === wanted
  )
    return "Roadrunner Transportation Systems";
  const host = url.hostname.replace(/^www\./, "").toLowerCase();
  const keys =
    host === "ups.com" && /^\/track\/?$/.test(url.pathname)
      ? ["tracknum"]
      : host === "fedex.com" &&
          /^\/(?:apps\/)?fedextrack\/?$/.test(url.pathname)
        ? ["trknbr", "tracknumbers"]
        : [];
  if (keys.length) {
    const values = keys.flatMap((key) => url.searchParams.getAll(key));
    if (
      values.length !== 1 ||
      normalizeTrackingNumber(values[0] ?? "") !==
        normalizeTrackingNumber(number)
    )
      return null;
    return host === "ups.com" ? "UPS" : host === "fedex.com" ? "FedEx" : null;
  }
  // Last-mile carriers' public trackers (Swiship, GOFO, OnTrac, UniUni…) name
  // the parcel once, in the path or a query value, in a format that family issues.
  const family = carrierFromHost(href);
  if (!family || family === "UPS" || family === "FedEx" || family === "USPS")
    return null;
  const named = [
    ...url.pathname.split("/"),
    ...url.searchParams.values(),
  ].filter((part) => normalizeTrackingNumber(part) === wanted);
  return named.length === 1 &&
    carrierFromNumberInContext(wanted, family) === family
    ? family
    : null;
}

const carrierHistoryWindow = z.object({
  id: z.uuid(),
  first: z.string().nullable(),
  last: z.string().nullable(),
});

/** Derive bounded carrier statements from the original source, without mirroring packets into another ledger. */
function sourceCarrierClaims(
  source: CarrierSourceEvidence,
  references: readonly string[],
): ShipmentCarrierClaim[] {
  const claims: ShipmentCarrierClaim[] = [];
  for (const number of references) {
    const reference = referencePattern(number);
    const containsReference = new RegExp(reference, "i");
    const reversed = new RegExp(trackingThenCarrier(reference, "(.+?)"), "i");
    const labeled = new RegExp(
      `^\\s*(${CARRIER_ATTRIBUTION_LABEL})?(.+?)${ATTRIBUTION_SEPARATOR}${TRACKING_LABEL}\\s*${reference}`,
      "i",
    );
    // A known carrier family can also sit beside the number without a label.
    const beside = new RegExp(
      `^\\s*(${CARRIER_ATTRIBUTION_LABEL})?([^\\n]+?)${ATTRIBUTION_SEPARATOR}${reference}\\s*$`,
      "i",
    );
    for (const text of source.texts) {
      const lines = text.split("\n");
      for (let index = 0; index < lines.length; index++) {
        for (
          let length = 1;
          length <= 4 && index + length <= lines.length;
          length++
        ) {
          const quote = lines.slice(index, index + length).join("\n");
          if (quote.length > 500 || !containsReference.test(quote)) continue;
          const attribution = labeled.exec(quote) ?? beside.exec(quote);
          const carrierAfterTracking = reversed.exec(quote)?.[1];
          const name = (carrierAfterTracking ?? attribution?.[2])
            ?.replace(/\s*\(\s*(?:formerly|previously)\b[^)]*\)\s*$/i, "")
            .trim();
          if (
            !name ||
            ((carrierAfterTracking || !attribution?.[1]) &&
              !readsAsCarrierName(name)) ||
            (carrierAfterTracking &&
              /^(?:today|tomorrow|yesterday|(?:mon|tues|wednes|thurs|fri|satur|sun)day)\b/i.test(
                name,
              )) ||
            /^(?:broker|merchant|seller|label provider)\s*:/i.test(name) ||
            intermediaryName.test(name)
          )
            continue;
          const claim: ShipmentCarrierClaim = {
            trackingNumber: number,
            carrierName: name.trim(),
            role: "carrier",
            service: null,
            evidence: { kind: "statement", quote },
          };
          if (retainedCarrierClaim(claim, text)) claims.push(claim);
        }
      }
    }
    for (const link of source.links) {
      const name = carrierTrackingLink(link.href, number);
      if (name)
        claims.push({
          trackingNumber: number,
          carrierName: name,
          role: "carrier",
          service: null,
          evidence: { kind: "link", href: link.href },
        });
    }
  }
  return claims;
}

// Match pre-normalized `searchText` via `ShipmentSourceCapture_searchText_gin_idx`.
// A second UNION branch falls back to legacy unbackfilled rows (`searchText IS NULL`,
// O(1) empty scan via `ShipmentSourceCapture_pending_offload_idx` once drained).
const legacyCaptureText = sql`upper(regexp_replace(coalesce(${shipmentSourceCapture.originalContent}->>'bodyText', '') || ' ' || coalesce(${shipmentSourceCapture.originalContent}->>'bodyHtml', '') || ' ' || coalesce(${shipmentSourceCapture.source}->>'content', '') || ' ' || coalesce(${shipmentSourceCapture.source}->>'url', ''), '[[:space:]]', '', 'g'))`;

/**
 * The capture text that mentions a reference, or null for one no search can
 * narrow. Real tracking numbers are at least eight characters and never one
 * repeated character. A shorter or degenerate reference matches nearly every
 * body, which the trigram index cannot narrow (tens of seconds over all captures).
 */
function mentionPattern(reference: string): string | null {
  const normalized = trackingIdentityNumber(reference);
  return normalized.length < 8 || /^(.)\1*$/u.test(normalized)
    ? null
    : `%${escapeLike(normalized)}%`;
}

/** Captures one Shipment's carrier history reads before it counts as truncated. */
const CARRIER_HISTORY_LIMIT = 2000;

const captureClaimColumns = {
  id: shipmentSourceCapture.id,
  carrierName: sql<
    string | null
  >`${shipmentSourceCapture.source}->>'carrierName'`,
  trackingNumber: sql<
    string | null
  >`${shipmentSourceCapture.source}->>'trackingNumber'`,
  kind: sql<string>`${shipmentSourceCapture.source}->>'kind'`,
  url: sql<string | null>`${shipmentSourceCapture.source}->>'url'`,
  content: sql<string | null>`${shipmentSourceCapture.source}->>'content'`,
  bodyText: sql<
    string | null
  >`${shipmentSourceCapture.originalContent}->>'bodyText'`,
  bodyHtml: sql<
    string | null
  >`${shipmentSourceCapture.originalContent}->>'bodyHtml'`,
  extractedEvidence: shipmentSourceCapture.extractedEvidence,
};

/** An unbound capture dated outside the Shipment's period describes another parcel. */
function outsideCarrierPeriod(
  period: { first: string | null; last: string | null } | undefined,
  window: { first: string | null; last: string | null },
) {
  if (!period?.first || !period.last || !window.first || !window.last)
    return false;
  const days = [period.first, period.last, window.first, window.last].map(
    (day) => Date.parse(day),
  );
  return (
    Math.max(...days) - Math.min(...days) >
    SHIPMENT_IDENTITY_PERIOD_DAYS * 86400000
  );
}

/** The explicit carrier claims one retained capture makes about a reference. */
async function captureCarrierClaims(
  db: Database,
  row: {
    carrierName: string | null;
    trackingNumber: string | null;
    kind: string;
    url: string | null;
    content: string | null;
    bodyText: string | null;
    bodyHtml: string | null;
    extractedEvidence: ExtractedCaptureEvidence | null;
  },
  reference: string,
  resolveName?: ResolveCarrierName,
) {
  const assessed = await assessCarrierPacket(
    db,
    { trackingNumber: reference, extraTrackingNumbers: [] },
    carrierCaptureEvidence({
      source: row,
      extractedEvidence: row.extractedEvidence,
      originalContent: { bodyText: row.bodyText, bodyHtml: row.bodyHtml },
    }),
    undefined,
    resolveName,
  );
  return assessed.explicit;
}

/**
 * {@link loadCarrierHistory} for many bound Shipments in three statements,
 * each with its one tracking reference and identity window. `truncated` marks
 * a history past the bounded scan, whose claims are incomplete.
 */
export async function loadShipmentCarrierHistories(
  db: Database,
  scopes: readonly {
    shipmentId: ShipmentId;
    reference: string;
    window: { first: string | null; last: string | null };
  }[],
  resolveName: ResolveCarrierName,
) {
  const histories = new Map(
    scopes.map((scope) => [
      scope.shipmentId,
      {
        claims: [] as Awaited<
          ReturnType<typeof assessCarrierPacket>
        >["explicit"],
        truncated: false,
      },
    ]),
  );
  if (!scopes.length) return histories;
  const database = getDb(db);
  const wanted = requestedRows(
    scopes.map((scope) => ({
      id: scope.shipmentId,
      pattern: mentionPattern(scope.reference),
    })),
    { id: "uuid", pattern: "text" },
    "carrier_scope",
  );
  const hits = z
    .array(
      z.object({
        shipmentId: z.string(),
        captureId: z.string(),
        bound: z.boolean(),
      }),
    )
    .parse(
      await database.execute(
        sql`SELECT ${wanted.col("id")}::text AS "shipmentId", hit.id::text AS "captureId", hit.bound
        FROM ${wanted.from}
        CROSS JOIN LATERAL (
          SELECT found.id, bool_or(found.bound) AS bound FROM (
            SELECT c.id, true AS bound FROM ${shipmentSourceCapture} c JOIN ${shipmentSourcePackage} p ON p."sourceKey" = c."sourceKey" WHERE p."shipmentId" = ${wanted.col("id")}
            UNION ALL
            SELECT ${shipmentSourceCapture.id}, false FROM ${shipmentSourceCapture} WHERE ${shipmentSourceCapture.searchText} LIKE ${wanted.col("pattern")}
            UNION ALL
            SELECT ${shipmentSourceCapture.id}, false FROM ${shipmentSourceCapture} WHERE ${shipmentSourceCapture.searchText} IS NULL AND ${legacyCaptureText} LIKE ${wanted.col("pattern")}
          ) found GROUP BY found.id LIMIT ${CARRIER_HISTORY_LIMIT + 1}
        ) hit`,
        "objects",
      ),
    );
  const byShipment = groupBy(hits, (hit) => hit.shipmentId);
  for (const [id, history] of histories)
    history.truncated = (byShipment[id]?.length ?? 0) > CARRIER_HISTORY_LIMIT;
  const readable = scopes.flatMap((scope) =>
    histories.get(scope.shipmentId)?.truncated
      ? []
      : (byShipment[scope.shipmentId] ?? []).map((hit) => ({
          ...hit,
          scope,
        })),
  );
  const captures = new Map(
    readable.length
      ? (
          await database
            .select(captureClaimColumns)
            .from(shipmentSourceCapture)
            .where(
              sql`${shipmentSourceCapture.id} = ANY(${uuidArrayParam(readable.map((hit) => hit.captureId))})`,
            )
        ).map((row) => [row.id, row])
      : [],
  );
  // Only current events naming this reference can date a capture's claims.
  const unbound = readable.filter((hit) => !hit.bound);
  const pairs = requestedRows(
    unbound.map((hit) => ({
      shipmentId: hit.shipmentId,
      captureId: hit.captureId,
      reference: trackingIdentityNumber(hit.scope.reference),
    })),
    { shipmentId: "uuid", captureId: "uuid", reference: "text" },
    "carrier_pair",
  );
  const eventDay = shipmentEventDaySql(sql`o.event`);
  const periods = new Map(
    unbound.length
      ? z
          .array(
            carrierHistoryWindow.extend({
              shipmentId: z.string(),
            }),
          )
          .parse(
            await database.execute(
              sql`SELECT ${pairs.col("shipmentId")}::text AS "shipmentId", ${pairs.col("captureId")}::text AS id, dated.first, dated.last
              FROM ${pairs.from}
              CROSS JOIN LATERAL (
                SELECT CASE WHEN bool_or(${eventDay} IS NULL) THEN NULL ELSE min(${eventDay})::text END AS first,
                  CASE WHEN bool_or(${eventDay} IS NULL) THEN NULL ELSE max(${eventDay})::text END AS last
                FROM ${shipmentObservationCapture} oc
                JOIN ${shipmentObservation} o ON o.id = oc."observationId" AND o."supersededById" IS NULL
                WHERE oc."captureId" = ${pairs.col("captureId")}
                  AND ${shipmentTrackingKeySql(sql`o.event->>'trackingNumber'`)} = ${pairs.col("reference")}
              ) dated`,
              "objects",
            ),
          )
          .map((period) => [`${period.shipmentId}:${period.id}`, period])
      : [],
  );
  for (const { shipmentId, captureId, bound, scope } of readable) {
    const capture = captures.get(captureId);
    if (
      !capture ||
      (!bound &&
        outsideCarrierPeriod(
          periods.get(`${shipmentId}:${captureId}`),
          scope.window,
        ))
    )
      continue;
    histories
      .get(scope.shipmentId)
      ?.claims.push(
        ...(await captureCarrierClaims(
          db,
          capture,
          scope.reference,
          resolveName,
        )),
      );
  }
  return histories;
}

/** Read existing captures and their source-event periods; held captures participate before first admission. */
export async function loadCarrierHistory(
  db: Database,
  scope: { references: readonly string[] } & (
    | { shipmentId: ShipmentId }
    | { window: Omit<z.infer<typeof carrierHistoryWindow>, "id"> }
  ),
) {
  const database = getDb(db);
  const shipmentId = "shipmentId" in scope ? scope.shipmentId : null;
  const current = shipmentId
    ? await database.execute(
        sql`SELECT first_day::text AS first, last_day::text AS last FROM ${shipmentIdentityWindowSql(sql`${shipmentId}::uuid`)} w`,
        "objects",
      )
    : null;
  const window = carrierHistoryWindow
    .omit({ id: true })
    .parse("window" in scope ? scope.window : current?.[0]);
  const bound = sql<boolean>`EXISTS (SELECT 1 FROM ${shipmentSourcePackage} p WHERE p."sourceKey" = ${shipmentSourceCapture}."sourceKey" AND p."shipmentId" = ${shipmentId}::uuid)`;
  const patterns = scope.references.flatMap(
    (number) => mentionPattern(number) ?? [],
  );
  const searchMentions = patterns.map(
    (pattern) => sql`${shipmentSourceCapture.searchText} LIKE ${pattern}`,
  );
  const legacyMentions = patterns.map(
    (pattern) => sql`${legacyCaptureText} LIKE ${pattern}`,
  );
  const candidates = sql.join(
    [
      sql`SELECT c.id FROM ${shipmentSourceCapture} c JOIN ${shipmentSourcePackage} p ON p."sourceKey" = c."sourceKey" WHERE p."shipmentId" = ${shipmentId}::uuid`,
      ...(searchMentions.length
        ? [
            sql`SELECT ${shipmentSourceCapture.id} FROM ${shipmentSourceCapture} WHERE ${sql.join(searchMentions, sql` OR `)}`,
            sql`SELECT ${shipmentSourceCapture.id} FROM ${shipmentSourceCapture} WHERE ${shipmentSourceCapture.searchText} IS NULL AND (${sql.join(legacyMentions, sql` OR `)})`,
          ]
        : []),
    ],
    sql` UNION `,
  );
  const idRows = await database.execute<{ id: string }>(
    sql`SELECT id FROM (${candidates}) candidate LIMIT ${CARRIER_HISTORY_LIMIT + 1}`,
    "objects",
  );
  const selectedIds = idRows
    .slice(0, CARRIER_HISTORY_LIMIT)
    .map((row) => row.id);
  const rows = selectedIds.length
    ? await database
        .select({
          ...captureClaimColumns,
          bound,
          events: sql<unknown>`coalesce((SELECT jsonb_agg(o.event) FROM ${shipmentObservationCapture} oc JOIN ${shipmentObservation} o ON o.id = oc."observationId" WHERE oc."captureId" = ${shipmentSourceCapture}."id" AND o."supersededById" IS NULL), '[]'::jsonb)`,
        })
        .from(shipmentSourceCapture)
        .where(
          sql`${shipmentSourceCapture.id} = ANY(${uuidArrayParam(selectedIds)})`,
        )
    : [];
  const selected = rows;
  // A capture can contain an admitted package and another held package. Only
  // current events naming this reference can date its claims; otherwise keep them conservatively.
  const eventDay = shipmentEventDaySql(sql`event`);
  const windows = await database.execute(
    sql`SELECT p->>'id' AS id, p->>'reference' AS reference,
    CASE WHEN count(event) = 0 OR count(*) FILTER (WHERE ${eventDay} IS NULL) > 0 THEN NULL ELSE min(${eventDay})::text END AS first,
    CASE WHEN count(event) = 0 OR count(*) FILTER (WHERE ${eventDay} IS NULL) > 0 THEN NULL ELSE max(${eventDay})::text END AS last
    FROM jsonb_array_elements(${JSON.stringify(
      selected.flatMap((row) =>
        scope.references.map((reference) => ({
          id: row.id,
          reference: trackingIdentityNumber(reference),
          events: row.events,
        })),
      ),
    )}::jsonb) p LEFT JOIN LATERAL jsonb_array_elements(p->'events') event
    ON ${shipmentTrackingKeySql(sql`event->>'trackingNumber'`)} = p->>'reference'
    GROUP BY p`,
    "objects",
  );
  const periods = z
    .array(carrierHistoryWindow.extend({ reference: z.string() }))
    .parse(windows);
  const claims: Awaited<ReturnType<typeof assessCarrierPacket>>["explicit"] =
    [];
  for (const row of selected) {
    for (const reference of scope.references) {
      const period = periods.find(
        (period) =>
          period.id === row.id &&
          period.reference === trackingIdentityNumber(reference),
      );
      if (!row.bound && outsideCarrierPeriod(period, window)) continue;
      claims.push(...(await captureCarrierClaims(db, row, reference)));
    }
  }
  return { claims, truncated: idRows.length > CARRIER_HISTORY_LIMIT, window };
}
