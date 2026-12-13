import { parseEntityId, type VendorId } from "@cubby/schemas/identifiers";
import { vendorHasDomain } from "@cubby/schemas/retailer-intake";
import { and, inArray, ne, or, sql } from "drizzle-orm";

import { notDeleted } from "~/server/db/helpers/predicates";
import {
  repositoryQueries,
  type RepositoryQueryInput,
} from "~/server/db/repository-access.boundary";
import { vendor } from "~/server/db/schema";
import { siblingRetailerDomains } from "~/server/domains/purchase-money/policy/sibling-retailers";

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

/**
 * Live Vendors of the known sibling retailer of `source` (Amazon for a Whole
 * Foods Market Vendor and the reverse), never `source` itself. A Vendor of no
 * sibling pair returns none: with its domains passed in, without a query.
 */
export async function loadSiblingVendorIds(
  db: RepositoryQueryInput,
  source: VendorId | string | VendorDomainsRow,
): Promise<VendorId[]> {
  const row =
    typeof source === "string"
      ? ((await loadVendorDomains(db, [source])).get(source) ?? null)
      : source;
  if (!row) return [];
  const domains = siblingRetailerDomains(row);
  if (!domains.length) return [];
  const like = (domain: string) => `%${domain}%`;
  const rows = await repositoryQueries(db)
    .select({
      id: vendor.id,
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
      ),
    );
  return rows
    .filter((candidate) =>
      domains.some((domain) => vendorHasDomain(candidate, domain)),
    )
    .map((candidate) => parseEntityId("vendor", candidate.id))
    .toSorted();
}
