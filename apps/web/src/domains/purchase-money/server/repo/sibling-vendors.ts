import { parseEntityId, type VendorId } from "@cubby/schemas/identifiers";
import { vendorHasDomain } from "@cubby/schemas/retailer-intake";
import { and, inArray, ne, or, sql } from "drizzle-orm";

import {
  areSiblingRetailerVendors,
  isMoreSpecificSiblingVendor,
  siblingRetailerDomains,
  type SiblingRetailerDomainGroup,
} from "~/domains/purchase-money/server/policy/sibling-retailers";
import { notDeleted } from "~/server/db/helpers/predicates";
import {
  repositoryQueries,
  type RepositoryQueryInput,
} from "~/server/db/repository-access.boundary";
import { vendor } from "~/server/db/schema";

type VendorDomainsRow = {
  id: string;
  website: string | null;
  browserDomains: readonly string[] | null;
};

/** Recorded domains of live Vendors by id. */
export async function loadVendorDomains(
  db: RepositoryQueryInput,
  vendorIds: readonly string[],
): Promise<Map<string, VendorDomainsRow>> {
  const ids = [...new Set(vendorIds)].map((id) => parseEntityId("vendor", id));
  if (!ids.length) return new Map();
  const rows = await repositoryQueries(db)
    .select({
      id: vendor.id,
      website: vendor.website,
      browserDomains: vendor.browserDomains,
    })
    .from(vendor)
    .where(and(inArray(vendor.id, ids), notDeleted(vendor)));
  return new Map(rows.map((row) => [row.id, row]));
}

async function loadSiblingVendorRows(
  db: RepositoryQueryInput,
  source: VendorId | string | VendorDomainsRow,
  options?: { siblingDomainGroups?: readonly SiblingRetailerDomainGroup[] },
): Promise<ResolvedSiblingVendor[]> {
  const row =
    typeof source === "string"
      ? ((await loadVendorDomains(db, [source])).get(source) ?? null)
      : source;
  if (!row) return [];
  const groups = options?.siblingDomainGroups;
  const domains = siblingRetailerDomains(row, groups);
  if (!domains.length) return [];
  const like = (domain: string) => `%${domain}%`;
  const rows = await repositoryQueries(db)
    .select({
      id: vendor.id,
      shortcode: vendor.shortcode,
      name: vendor.name,
      aliases: vendor.aliases,
      website: vendor.website,
      browserDomains: vendor.browserDomains,
    })
    .from(vendor)
    .where(
      and(
        notDeleted(vendor),
        ne(vendor.id, parseEntityId("vendor", row.id)),
        or(
          ...domains.flatMap((domain) => [
            sql`lower(coalesce(${vendor.website}, '')) LIKE ${like(domain)}`,
            sql`EXISTS (SELECT 1 FROM unnest(${vendor.browserDomains}) AS d WHERE lower(d) LIKE ${like(domain)})`,
          ]),
        ),
        // Exclude brand-only Vendors sharing a retailer website (referenced only
        // as Product.brandId, with no live Purchases, VendorAccounts,
        // SourceOrderObservations, order email senders, or browser domains).
        sql`NOT (
          EXISTS (
            SELECT 1 FROM "Product" p
            WHERE p."brandId" = ${vendor.id} AND ${notDeleted("p")}
          )
          AND NOT EXISTS (
            SELECT 1 FROM "Purchase" pur
            WHERE pur."vendorId" = ${vendor.id} AND ${notDeleted("pur")}
          )
          AND NOT EXISTS (
            SELECT 1 FROM "VendorAccount" va
            WHERE va."vendorId" = ${vendor.id} AND ${notDeleted("va")}
          )
          AND NOT EXISTS (
            SELECT 1 FROM "SourceOrderObservation" soo
            WHERE soo."vendorId" = ${vendor.id}
          )
          AND coalesce(array_length(${vendor.orderEmailSenders}, 1), 0) = 0
          AND coalesce(array_length(${vendor.browserDomains}, 1), 0) = 0
        )`,
      ),
    );
  return rows
    .filter((candidate) => areSiblingRetailerVendors(row, candidate, groups))
    .map((candidate) => ({
      id: parseEntityId("vendor", candidate.id),
      shortcode: candidate.shortcode,
      name: candidate.name,
      aliases: candidate.aliases ?? [],
      website: candidate.website,
      browserDomains: candidate.browserDomains ?? [],
    }));
}

/**
 * Live Vendors of the known sibling retailer of `source` (Amazon for a Whole
 * Foods Market Vendor and the reverse), never `source` itself. A Vendor of no
 * sibling pair returns none: with its domains passed in, without a query.
 */
export async function loadSiblingVendorIds(
  db: RepositoryQueryInput,
  source: VendorId | string | VendorDomainsRow,
  options?: { siblingDomainGroups?: readonly SiblingRetailerDomainGroup[] },
): Promise<VendorId[]> {
  const rows = await loadSiblingVendorRows(db, source, options);
  return rows.map((candidate) => candidate.id).toSorted();
}

type ResolvedSiblingVendor = {
  id: VendorId;
  shortcode: string;
  name: string;
  aliases: string[];
  website: string | null;
  browserDomains: string[];
};

/**
 * The sole live more-specific sibling Vendor of `source` owning `targetDomain`
 * (e.g. Whole Foods Market for Amazon), or null when none or several match.
 */
export async function resolveMoreSpecificSiblingVendor(
  db: RepositoryQueryInput,
  source: VendorDomainsRow & { id: string },
  targetDomain: string | null,
): Promise<ResolvedSiblingVendor | null> {
  if (!targetDomain) return null;
  const rows = await loadSiblingVendorRows(db, source);
  const matches = rows.filter(
    (candidate) =>
      vendorHasDomain(candidate, targetDomain) &&
      isMoreSpecificSiblingVendor(candidate, source),
  );
  return matches.length === 1 ? matches[0]! : null;
}
