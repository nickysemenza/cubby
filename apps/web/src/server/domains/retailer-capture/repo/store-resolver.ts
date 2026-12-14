import {
  normalizeBrowserDomain,
  type BrowserCompanionSettings,
} from "@cubby/schemas/browser-companion";
import {
  parseEntityId,
  parseShortcodeFor,
  type VendorId,
  type VendorShortcode,
} from "@cubby/schemas/identifiers";
import { and, isNull, or, sql } from "drizzle-orm";

import type { Database } from "~/server/db";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { siblingRetailerDomains } from "~/server/domains/purchase-money/policy/sibling-retailers";
import { loadSiblingVendorIds } from "~/server/domains/purchase-money/repo/sibling-vendors";
import { vendor } from "~/server/generated/identity-storage-tables.gen";

import {
  effectiveDeniedDomains,
  vendorDomainsOf,
} from "../policy/browser-policy";
import {
  approvalScope,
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
 * The exact store scope "Remember" approves for a page, read from the same
 * Vendor resolution: its verified domain covering the host, else the host's
 * registrable domain (tenant-scoped on shared platforms). Null when denied.
 */
export function storeApprovalScope(
  host: string,
  resolution: StoreResolution,
  settings: BrowserCompanionSettings,
): string | null {
  return approvalScope(host, {
    vendorDomains:
      resolution.kind === "resolved" ? resolution.vendor.domains : [],
    deniedDomains: effectiveDeniedDomains(settings),
  });
}
