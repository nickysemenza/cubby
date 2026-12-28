/**
 * Known sibling retailers: distinct Vendors that share one order-number space,
 * so one member's order can arrive as mail under one and as a captured
 * receipt under the other (a Whole Foods Market order placed through Amazon).
 * Only an exact order id converges siblings, and only for the same member;
 * any other cross-Vendor order id collision stays held.
 */
import {
  canonicalOrderId,
  normalizeOrderKey,
} from "@cubby/schemas/purchase-order-identity";
import { vendorHasDomain } from "@cubby/schemas/retailer-intake";

type VendorDomains = {
  website: string | null;
  browserDomains: readonly string[] | null;
};

export type SiblingRetailerDomainGroup = readonly [string, string];

/**
 * Each pair lists its domains from least to most specific: the more specific
 * Vendor is the merchant that actually sold the order, so a Purchase moves
 * toward it and never away from it.
 */
const SIBLING_RETAILER_DOMAINS = [
  ["amazon.com", "wholefoodsmarket.com"],
] as const satisfies readonly SiblingRetailerDomainGroup[];

/** The sibling domain set a Vendor belongs to, preferring its own `website` over aliases. */
function siblingSlot(
  vendor: VendorDomains,
  groups: readonly SiblingRetailerDomainGroup[] = SIBLING_RETAILER_DOMAINS,
): { pair: readonly string[]; rank: number } | null {
  if (vendor.website) {
    const websiteOnly = { website: vendor.website, browserDomains: null };
    for (const pair of groups) {
      for (let rank = pair.length - 1; rank >= 0; rank--) {
        if (vendorHasDomain(websiteOnly, pair[rank]!)) return { pair, rank };
      }
    }
  }
  for (const pair of groups) {
    // The most specific domain wins when a Vendor records both without a website.
    for (let rank = pair.length - 1; rank >= 0; rank--) {
      if (vendorHasDomain(vendor, pair[rank]!)) return { pair, rank };
    }
  }
  return null;
}

/** Sibling domains of a Vendor (excluding its own), or none. */
export function siblingRetailerDomains(
  vendor: VendorDomains,
  groups: readonly SiblingRetailerDomainGroup[] = SIBLING_RETAILER_DOMAINS,
): string[] {
  const slot = siblingSlot(vendor, groups);
  return slot ? slot.pair.filter((_, rank) => rank !== slot.rank) : [];
}

/** Whether two Vendors are distinct members of one known sibling pair. */
export function areSiblingRetailerVendors(
  a: VendorDomains,
  b: VendorDomains,
  groups: readonly SiblingRetailerDomainGroup[] = SIBLING_RETAILER_DOMAINS,
): boolean {
  const left = siblingSlot(a, groups);
  const right = siblingSlot(b, groups);
  return (
    left !== null &&
    right !== null &&
    left.pair === right.pair &&
    left.rank !== right.rank
  );
}

/**
 * Whether `candidate` is the more specific sibling of `existing` (Whole Foods
 * Market over Amazon): an order booked under `existing` moves to `candidate`.
 */
export function isMoreSpecificSiblingVendor(
  candidate: VendorDomains,
  existing: VendorDomains,
): boolean {
  const left = siblingSlot(candidate);
  const right = siblingSlot(existing);
  return (
    left !== null &&
    right !== null &&
    left.pair === right.pair &&
    left.rank > right.rank
  );
}

/** Whether a Vendor is the less-specific member of a known sibling pair (e.g. Amazon). */
export function isLessSpecificSiblingVendor(
  vendor: VendorDomains,
  groups: readonly SiblingRetailerDomainGroup[] = SIBLING_RETAILER_DOMAINS,
): boolean {
  const slot = siblingSlot(vendor, groups);
  return slot !== null && slot.rank < slot.pair.length - 1;
}

const WHOLE_FOODS_DOMAIN = "wholefoodsmarket.com";
const AMAZON_DOMAIN = "amazon.com";

// Amazon ALM storefront brand ids (base64 of "UFG Whole Foods" and "Amazon Fresh").
const WFM_ALM_BRAND_ID = "VUZHIFdob2xlIEZvb2Rz";
const FRESH_ALM_BRAND_ID = "QW1hem9uIEZyZXNo";

const WFM_MAIL_SUBJECT_RE =
  /^\s*(?:your\s+whole\s+foods\s+market\s+(?:pickup\s+)?order\b|whole\s+foods\s+market\s+(?:was\s+unable\s+to\s+deliver|order\b|receipt\b)|your\s+whole\s+foods\s+market\s+receipt\b)/iu;
const WFM_MAIL_BODY_RE =
  /\b(?:take\s+care,\s+whole\s+foods\s+market|for\s+questions\s+about\s+your\s+whole\s+foods\s+market\s+order|online\s+trip\s+with\s+whole\s+foods\s+market|experience\s+with\s+this\s+whole\s+foods\s+market\s+order)\b/iu;

const FRESH_MAIL_SUBJECT_RE =
  /^\s*(?:your\s+amazon\s+fresh\s+(?:pickup\s+)?order\b|amazon\s+fresh\s+(?:was\s+unable\s+to\s+deliver|order\b|receipt\b))/iu;
const FRESH_MAIL_BODY_RE =
  /\b(?:take\s+care,\s+amazon\s+fresh|for\s+questions\s+about\s+your\s+amazon\s+fresh\s+order|online\s+trip\s+with\s+amazon\s+fresh|experience\s+with\s+this\s+amazon\s+fresh\s+order)\b/iu;

const AMAZON_MAIL_SELLER_RE =
  /\b(?:amazon\.com|amazon\s+fresh|your\s+amazon\.com\s+order)\b|^\s*(?:ordered|shipped|delivered|out\s+for\s+delivery|arriving|your\s+package|item\s+canceled\s+for\s+your\s+amazon\.com\s+order):?/iu;

const AMAZON_ORDER_DETAIL_PATH_RE =
  /^\/(?:uff\/your-account\/order-details|fopo\/order-details|gp\/your-account\/order-details|your-orders\/order-details)(?:\/|$)/iu;
const AMAZON_GROCERY_ORDER_DETAIL_PATH_RE =
  /^\/(?:uff\/your-account\/order-details|fopo\/order-details)(?:\/|$)/iu;

const WFM_PAGE_HEADER_LINE_RE =
  /^(?:whole\s+foods\s+market\s+(?:delivery|pickup)|purchased\s+at\s+whole\s+foods\s+market)$/iu;
const FRESH_PAGE_HEADING_RE =
  /^(?:amazon\s+fresh\s+(?:delivery|pickup)|purchased\s+at\s+amazon\s+fresh)$/iu;
const PAGE_ITEMS_BOUNDARY_RE =
  /^(?:items\s+in\s+your\s+order|order\s+summary|items\s+ordered)\b/iu;

const WFM_MERCHANT_RE =
  /^whole\s+foods(?:\s+market)?(?:\s*[-–—]\s*\S.*|\s+(?:delivery|pickup))?$/iu;
const AMAZON_SUBSTORE_MERCHANT_RE = /^amazon\s+fresh\b/iu;

function isAmazonHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return host === AMAZON_DOMAIN || host.endsWith(`.${AMAZON_DOMAIN}`);
}

/**
 * Extract `almBrandId` values ONLY when printed directly on an Amazon grocery
 * order-detail URL (`/uff/your-account/order-details` or `/fopo/order-details`,
 * including `gp/r.html?U=...` wrappers). When `orderId` is given, any URL
 * carrying an explicit order-ID parameter must unambiguously match `orderId`.
 * Reads every repeated `almBrandId` parameter so conflicting WFM + Fresh values
 * fail closed.
 */
function groceryOrderDetailBrandIds(
  urls: readonly string[],
  orderId?: string | null,
): Set<string> {
  const brandIds = new Set<string>();
  const wanted = orderId ? normalizeOrderKey(orderId) : null;
  const visit = (raw: string, depth: number) => {
    if (depth > 2) return;
    let parsed: URL;
    try {
      parsed = new URL(raw);
    } catch {
      // SILENT: ignore malformed link URLs in untrusted mail content.
      return;
    }
    if (!isAmazonHost(parsed.hostname)) return;
    if (AMAZON_GROCERY_ORDER_DETAIL_PATH_RE.test(parsed.pathname)) {
      let matchesOrder = true;
      if (wanted) {
        const urlOrderIds = new Set<string>();
        for (const [key, value] of parsed.searchParams.entries()) {
          if (!/^(?:orderid|oid)$/iu.test(key)) continue;
          const normalized = normalizeOrderKey(value);
          if (normalized) urlOrderIds.add(normalized);
        }
        if (
          urlOrderIds.size > 0 &&
          !(urlOrderIds.size === 1 && urlOrderIds.has(wanted))
        ) {
          matchesOrder = false;
        }
      }
      if (matchesOrder) {
        for (const brandId of parsed.searchParams.getAll("almBrandId")) {
          if (brandId) brandIds.add(brandId);
        }
      }
    }
    for (const wrapped of parsed.searchParams.getAll("U")) {
      if (wrapped) visit(wrapped, depth + 1);
    }
  };
  for (const url of urls) visit(url, 0);
  return brandIds;
}

const URL_IN_TEXT_RE = /https?:\/\/[^\s<>()"']+/giu;

function amazonGroceryBrandIdsInMail(
  text: string,
  links: readonly string[],
  orderId?: string | null,
): Set<string> {
  const textUrls = [...text.matchAll(URL_IN_TEXT_RE)].map((match) => match[0]);
  return groceryOrderDetailBrandIds([...links, ...textUrls], orderId);
}

function hasWfmMailSellerSignal(
  subject: string,
  text: string,
  brandIds: ReadonlySet<string>,
): boolean {
  return (
    WFM_MAIL_SUBJECT_RE.test(subject) ||
    WFM_MAIL_BODY_RE.test(text) ||
    brandIds.has(WFM_ALM_BRAND_ID)
  );
}

function hasFreshMailSellerSignal(
  subject: string,
  text: string,
  brandIds: ReadonlySet<string>,
): boolean {
  return (
    FRESH_MAIL_SUBJECT_RE.test(subject) ||
    FRESH_MAIL_BODY_RE.test(text) ||
    brandIds.has(FRESH_ALM_BRAND_ID)
  );
}

/** Whether mail subject, body, or grocery order-detail links carry explicit Amazon Fresh seller evidence. */
export function hasFreshMailSellerEvidence(input: {
  subject: string | null;
  text: string;
  links?: readonly string[];
  orderId?: string | null;
}): boolean {
  const subject = input.subject ?? "";
  const text = input.text ?? "";
  const brandIds = amazonGroceryBrandIdsInMail(
    text,
    input.links ?? [],
    input.orderId,
  );
  return hasFreshMailSellerSignal(subject, text, brandIds);
}

/**
 * The more-specific sibling domain proved by an Email's seller evidence, or
 * null when the mail belongs to the source retailer, is Amazon Fresh, cites
 * only 365-brand item titles, or carries conflicting seller signals.
 */
export function siblingDomainFromMailEvidence(
  input: {
    subject: string | null;
    text: string;
    links?: readonly string[];
    orderId?: string | null;
  },
  sourceVendor: VendorDomains,
): string | null {
  const slot = siblingSlot(sourceVendor);
  if (!slot || slot.pair[slot.rank] !== AMAZON_DOMAIN) return null;
  const subject = input.subject ?? "";
  const text = input.text ?? "";
  const brandIds = amazonGroceryBrandIdsInMail(
    text,
    input.links ?? [],
    input.orderId,
  );
  const isWfm = hasWfmMailSellerSignal(subject, text, brandIds);
  const isFresh = hasFreshMailSellerSignal(subject, text, brandIds);
  if (isWfm && !isFresh) return WHOLE_FOODS_DOMAIN;
  return null;
}

/**
 * Whether an authenticated mail from a shared Amazon/Whole Foods sender
 * affirmatively proves Amazon (including Amazon Fresh and ordinary Amazon
 * orders) without conflicting Whole Foods Market seller evidence.
 */
export function hasExplicitAmazonMailEvidence(input: {
  subject: string | null;
  text: string;
  links?: readonly string[];
  orderId?: string | null;
}): boolean {
  const subject = input.subject ?? "";
  const text = input.text ?? "";
  const brandIds = amazonGroceryBrandIdsInMail(
    text,
    input.links ?? [],
    input.orderId,
  );
  if (hasWfmMailSellerSignal(subject, text, brandIds)) return false;
  if (hasFreshMailSellerSignal(subject, text, brandIds)) return true;
  return (
    AMAZON_MAIL_SELLER_RE.test(subject) || AMAZON_MAIL_SELLER_RE.test(text)
  );
}

const HEADER_ORDER_ID_LINE_RE =
  /^\s*order(?:\s+(?:number|id|details))?\s*[#:]+\s*([A-Z0-9][A-Z0-9-]{4,})\b/iu;
const AMAZON_3_7_7_RE = /\b\d{3}-\d{7}-\d{7}\b/gu;

function pageMatchesOrderId(
  page: { url?: string | null; finalUrl?: string | null; text?: string | null },
  orderId: string,
): boolean {
  const wanted = normalizeOrderKey(orderId);
  const canonical = canonicalOrderId(orderId);
  if (!wanted || !canonical) return false;
  const urlOrderIds = new Set<string>();
  for (const raw of [page.finalUrl, page.url]) {
    if (!raw) continue;
    try {
      const parsed = new URL(raw);
      for (const [key, value] of parsed.searchParams.entries()) {
        if (!/^(?:orderid|oid)$/iu.test(key)) continue;
        const normalized = normalizeOrderKey(value);
        if (normalized) urlOrderIds.add(normalized);
      }
    } catch {
      // SILENT: ignore malformed page URLs in captured browser evidence.
    }
  }
  if (urlOrderIds.size > 0) {
    return urlOrderIds.size === 1 && urlOrderIds.has(wanted);
  }
  const headerIds = new Set<string>();
  for (const rawLine of (page.text ?? "").split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (!line) continue;
    if (PAGE_ITEMS_BOUNDARY_RE.test(line)) break;
    for (const match of line.matchAll(AMAZON_3_7_7_RE)) {
      headerIds.add(normalizeOrderKey(match[0]));
    }
    const headerMatch = HEADER_ORDER_ID_LINE_RE.exec(line);
    if (headerMatch?.[1] && /\d/u.test(headerMatch[1])) {
      headerIds.add(normalizeOrderKey(headerMatch[1]));
    }
  }
  return headerIds.size === 1 && headerIds.has(wanted);
}

function isAmazonOrderDetailUrl(raw: string | null | undefined): boolean {
  if (!raw) return false;
  try {
    const parsed = new URL(raw);
    return (
      isAmazonHost(parsed.hostname) &&
      AMAZON_ORDER_DETAIL_PATH_RE.test(parsed.pathname)
    );
  } catch {
    // SILENT: ignore malformed page URLs in captured browser evidence.
    return false;
  }
}

function inspectPageSellerSignals(
  input: {
    pages: readonly {
      url?: string | null;
      finalUrl?: string | null;
      headings?: readonly string[] | null;
      text?: string | null;
    }[];
    orderId?: string | null;
  },
  sourceVendor: VendorDomains,
): { sawWfm: boolean; sawFresh: boolean } {
  const slot = siblingSlot(sourceVendor);
  if (!slot || slot.pair[slot.rank] !== AMAZON_DOMAIN)
    return { sawWfm: false, sawFresh: false };
  let sawWfm = false;
  let sawFresh = false;
  for (const page of input.pages) {
    const pageUrl = page.finalUrl ?? page.url;
    if (!isAmazonOrderDetailUrl(pageUrl)) continue;
    if (input.orderId && !pageMatchesOrderId(page, input.orderId)) continue;
    for (const rawHeading of page.headings ?? []) {
      const heading = rawHeading.trim();
      if (!heading) continue;
      if (PAGE_ITEMS_BOUNDARY_RE.test(heading)) break;
      if (FRESH_PAGE_HEADING_RE.test(heading)) sawFresh = true;
      else if (WFM_PAGE_HEADER_LINE_RE.test(heading)) sawWfm = true;
    }
    if (page.text) {
      for (const rawLine of page.text.split(/\r?\n/u)) {
        const line = rawLine.trim();
        if (!line) continue;
        if (PAGE_ITEMS_BOUNDARY_RE.test(line)) break;
        if (FRESH_PAGE_HEADING_RE.test(line)) sawFresh = true;
        else if (WFM_PAGE_HEADER_LINE_RE.test(line)) sawWfm = true;
      }
    }
  }
  return { sawWfm, sawFresh };
}

/** Whether captured single-order detail page(s) carry explicit Amazon Fresh seller evidence. */
export function hasFreshPageSellerEvidence(
  input: {
    pages: readonly {
      url?: string | null;
      finalUrl?: string | null;
      headings?: readonly string[] | null;
      text?: string | null;
    }[];
    orderId?: string | null;
  },
  sourceVendor: VendorDomains,
): boolean {
  return inspectPageSellerSignals(input, sourceVendor).sawFresh;
}

/**
 * The more-specific sibling domain proved by captured single-order detail
 * page(s) (e.g. Amazon's `/uff/your-account/order-details` heading
 * "Whole Foods Market delivery"). Ignores multi-order history list pages,
 * "Amazon Counter at Whole Foods Market" pickup destinations, Amazon Fresh,
 * item titles, and pages for other orders.
 */
export function siblingDomainFromPageEvidence(
  input: {
    pages: readonly {
      url?: string | null;
      finalUrl?: string | null;
      headings?: readonly string[] | null;
      text?: string | null;
    }[];
    orderId?: string | null;
  },
  sourceVendor: VendorDomains,
): string | null {
  const { sawWfm, sawFresh } = inspectPageSellerSignals(input, sourceVendor);
  return sawWfm && !sawFresh ? WHOLE_FOODS_DOMAIN : null;
}

/** Whether a captured merchant string explicitly names an Amazon sub-store (such as Amazon Fresh) that must stay under Amazon. */
export function hasExplicitAmazonSubstoreMerchant(
  merchant: string | null | undefined,
): boolean {
  return AMAZON_SUBSTORE_MERCHANT_RE.test((merchant ?? "").trim());
}

/**
 * The more-specific sibling domain proved by an order's recorded merchant name
 * (e.g. "Whole Foods Market - Midtown"), excluding 365-brand and Amazon Fresh.
 */
export function siblingDomainFromMerchantName(
  merchant: string | null | undefined,
  sourceVendor: VendorDomains,
): string | null {
  const slot = siblingSlot(sourceVendor);
  if (!slot || slot.pair[slot.rank] !== AMAZON_DOMAIN) return null;
  const trimmed = (merchant ?? "").trim();
  if (!trimmed || hasExplicitAmazonSubstoreMerchant(trimmed)) return null;
  return WFM_MERCHANT_RE.test(trimmed) ? WHOLE_FOODS_DOMAIN : null;
}
