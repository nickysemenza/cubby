/**
 * Known sibling retailers: distinct Vendors that share one order-number space,
 * so one member's order can arrive as mail under one and as a captured
 * receipt under the other (a Whole Foods Market order placed through Amazon).
 * Only an exact order id converges siblings, and only for the same member;
 * any other cross-Vendor order id collision stays held.
 */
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
