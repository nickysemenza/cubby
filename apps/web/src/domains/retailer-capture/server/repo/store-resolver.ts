import { normalizeBrowserDomain } from "@cubby/schemas/browser-companion";
import {
  parseEntityId,
  parseShortcodeFor,
  type VendorId,
  type VendorShortcode,
} from "@cubby/schemas/identifiers";
import { and, isNull, or, sql } from "drizzle-orm";

import {
  hasExplicitAmazonSubstoreMerchant,
  hasFreshPageSellerEvidence,
  siblingDomainFromMerchantName,
  siblingDomainFromPageEvidence,
  siblingRetailerDomains,
} from "~/domains/purchase-money/server/policy/sibling-retailers";
import {
  loadSiblingVendorIds,
  loadVendorDomains,
  resolveMoreSpecificSiblingVendor,
} from "~/domains/purchase-money/server/repo/sibling-vendors";
import type { BrowserExtractedOrder } from "~/server/ai/policy/prompts/browser-clip";
import type { Database } from "~/server/db";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { vendor } from "~/server/generated/identity-storage-tables.gen";

import { vendorDomainsOf } from "../policy/browser-policy";
import {
  registrableDomain,
  resolveVendorCandidates,
} from "../policy/domain-scope";
import { memberAccounts, type AccountRow, type CaptureMember } from "./grants";

/** The Vendor a page belongs to, with its sibling retailers. */
export type StoreVendor = {
  vendorId: VendorId;
  vendorShortcode: VendorShortcode;
  vendorName: string;
  website: string | null;
  browserDomains: string[];
  orderUrlTemplate: string | null;
  /** Recorded domains, normalized. */
  domains: string[];
  /** The Vendor and its known sibling retailers (Amazon ↔ Whole Foods Market). */
  vendorIds: VendorId[];
};

export type StoreResolution =
  | {
      kind: "resolved";
      vendor: StoreVendor;
      /** The member's one live account there; null when none or several. */
      account: AccountRow | null;
      /** More than one live account of the member's at this Vendor. */
      accountAmbiguous: boolean;
    }
  | { kind: "unknown" }
  | { kind: "ambiguous" };

const MAX_CANDIDATES = 200;

/**
 * The one Vendor whose recorded domain covers this host, read the same way by
 * every Browser Companion route (context, clip, missing orders, background
 * work and settings): the most specific recorded domain wins, a sibling
 * retailer's alias yields to the Vendor that owns the domain, and any other
 * tie is ambiguous. A known Vendor resolves even before the member has an
 * account there.
 */
export async function resolveStoreVendor(
  db: Database,
  member: CaptureMember,
  host: string,
): Promise<StoreResolution> {
  const normalized = normalizeBrowserDomain(host);
  const registrable = normalized ? registrableDomain(normalized) : null;
  if (!normalized || !registrable) return { kind: "unknown" };
  const like = `%${registrable}%`;
  const rows = await repositoryQueries(db)
    .select({
      id: vendor.id,
      shortcode: vendor.shortcode,
      name: vendor.name,
      website: vendor.website,
      browserDomains: vendor.browserDomains,
      orderUrlTemplate: vendor.orderUrlTemplate,
    })
    .from(vendor)
    .where(
      and(
        isNull(vendor.deletedAt),
        isNull(vendor.systemKey),
        or(
          sql`lower(coalesce(${vendor.website}, '')) LIKE ${like}`,
          sql`EXISTS (SELECT 1 FROM unnest(${vendor.browserDomains}) AS d WHERE lower(d) LIKE ${like})`,
        ),
      ),
    )
    .orderBy(
      sql`CASE WHEN EXISTS (SELECT 1 FROM unnest(${vendor.browserDomains}) AS d WHERE lower(d) LIKE ${like}) THEN 0 ELSE 1 END`,
      sql`CASE WHEN ${vendor.website} IS NULL THEN 1 ELSE 0 END`,
      sql`length(coalesce(${vendor.website}, ''))`,
      vendor.id,
    )
    .limit(MAX_CANDIDATES + 1);
  // Fail closed rather than resolving on a truncated candidate set that could
  // hide a tied competitor or the true domain owner.
  if (rows.length > MAX_CANDIDATES) return { kind: "ambiguous" };
  const { candidates, primaryTie } = resolveVendorCandidates(
    normalized,
    rows.map((row) => ({
      ...row,
      domains: vendorDomainsOf(row),
      explicitDomains: (row.browserDomains ?? [])
        .map((domain) => normalizeBrowserDomain(domain))
        .filter((domain): domain is string => domain !== null),
    })),
    siblingRetailerDomains,
  );
  if (candidates.length === 0) return { kind: "unknown" };
  let match = candidates.length === 1 ? candidates[0]! : null;
  if (!match) {
    // Final tie-break: when multiple primary store Vendors still tie (for
    // example, a retailer and private-label brand rows sharing its root URL),
    // resolve if the member holds a VendorAccount at exactly one of them.
    // Never use this for sub-path-only ties (e.g. two marketplace sellers).
    if (!primaryTie) return { kind: "ambiguous" };
    const tiedIds = candidates.map((row) => parseEntityId("vendor", row.id));
    const tiedAccounts = await memberAccounts(db, member, {
      vendorIds: tiedIds,
    });
    const accountVendorIds = new Set(tiedAccounts.map((row) => row.vendorId));
    const owned = candidates.filter((row) =>
      accountVendorIds.has(parseEntityId("vendor", row.id)),
    );
    if (owned.length !== 1) return { kind: "ambiguous" };
    match = owned[0]!;
  }
  const vendorId = parseEntityId("vendor", match.id);
  const [siblings, accounts] = await Promise.all([
    loadSiblingVendorIds(db, match),
    memberAccounts(db, member, { vendorIds: [vendorId] }),
  ]);
  return {
    kind: "resolved",
    vendor: {
      vendorId,
      vendorShortcode: parseShortcodeFor("vendor", match.shortcode),
      vendorName: match.name,
      website: match.website,
      browserDomains: match.browserDomains ?? [],
      orderUrlTemplate: match.orderUrlTemplate,
      domains: match.domains,
      vendorIds: [vendorId, ...siblings],
    },
    account: accounts.length === 1 ? accounts[0]! : null,
    accountAmbiguous: accounts.length > 1,
  };
}

/**
 * When captured order-detail pages on a less-specific sibling host (Amazon)
 * carry unambiguous seller evidence for a more-specific sibling (Whole Foods
 * Market), attach the canonical seller name to the extracted order while
 * keeping browser host authority and account bindings on the host Vendor.
 */
export async function orderWithSiblingMerchant(
  tx: Database,
  input: {
    order: BrowserExtractedOrder;
    vendor:
      | {
          id: string;
          website: string | null;
          browserDomains: readonly string[];
        }
      | { vendorId: string };
    pages: readonly {
      url?: string | null;
      finalUrl?: string | null;
      headings?: readonly string[] | null;
      text?: string | null;
    }[];
  },
): Promise<{
  order: BrowserExtractedOrder;
  promotedSiblingDomain: string | null;
}> {
  if (hasExplicitAmazonSubstoreMerchant(input.order.merchantName))
    return { order: input.order, promotedSiblingDomain: null };
  const vendorDomains =
    "id" in input.vendor
      ? input.vendor
      : ((await loadVendorDomains(tx, [input.vendor.vendorId])).get(
          input.vendor.vendorId,
        ) ?? null);
  if (!vendorDomains)
    return { order: input.order, promotedSiblingDomain: null };
  // Preserve explicit Amazon Fresh page evidence as a conflict marker so a
  // generic extracted merchant on a Fresh page cannot later be promoted by WFM mail.
  if (
    hasFreshPageSellerEvidence(
      { pages: input.pages, orderId: input.order.orderId },
      vendorDomains,
    )
  ) {
    return {
      order: { ...input.order, merchantName: "Amazon Fresh" },
      promotedSiblingDomain: null,
    };
  }
  const strippedOrder =
    siblingDomainFromMerchantName(input.order.merchantName, vendorDomains) !==
    null
      ? { ...input.order, merchantName: null }
      : input.order;
  const siblingDomain = siblingDomainFromPageEvidence(
    { pages: input.pages, orderId: input.order.orderId },
    vendorDomains,
  );
  if (!siblingDomain)
    return { order: strippedOrder, promotedSiblingDomain: null };
  const promotedSibling = await resolveMoreSpecificSiblingVendor(
    tx,
    vendorDomains,
    siblingDomain,
  );
  if (!promotedSibling)
    return { order: strippedOrder, promotedSiblingDomain: null };
  return {
    order: {
      ...input.order,
      merchantName:
        siblingDomain === "wholefoodsmarket.com"
          ? "Whole Foods Market"
          : promotedSibling.name,
    },
    promotedSiblingDomain: siblingDomain,
  };
}
