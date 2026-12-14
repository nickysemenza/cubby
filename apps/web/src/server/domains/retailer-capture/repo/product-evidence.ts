import type { ProductId, VendorId } from "@cubby/schemas/identifiers";
import { and, desc, eq, inArray, isNull, or } from "drizzle-orm";

import type { Database } from "~/server/db";
import { browserProductEvidence } from "~/server/db/browser-companion-schema";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { product } from "~/server/generated/identity-storage-tables.gen";

import { verifiedPageUrl } from "../policy/domain-scope";
import type { CaptureMember } from "./grants";

/**
 * Record a Product listing URL the member's browser read literally from an
 * order row at a Vendor. Only a verified HTTPS URL is kept. Evidence is the
 * member's own: another member's observation of the same URL is a separate
 * row, never shared. True when the URL is new for this member and Product.
 */
export async function recordProductEvidence(
  db: Database,
  member: CaptureMember,
  input: {
    vendorId: VendorId;
    productId: ProductId;
    url: string;
    sku: string | null;
  },
): Promise<boolean> {
  const url = verifiedPageUrl(input.url);
  if (!url) return false;
  const rows = await repositoryQueries(db)
    .insert(browserProductEvidence)
    .values({
      ledgerPartyId: member.ledgerPartyId,
      vendorId: input.vendorId,
      productId: input.productId,
      url,
      sku: input.sku,
    })
    .onConflictDoNothing({
      target: [
        browserProductEvidence.ledgerPartyId,
        browserProductEvidence.productId,
        browserProductEvidence.url,
      ],
    })
    .returning({ id: browserProductEvidence.id });
  return rows.length > 0;
}

/** Listing URLs this member's browser observed per Product, newest first. */
export async function productEvidenceUrls(
  db: Database,
  member: CaptureMember,
  productIds: readonly string[],
): Promise<Map<string, string[]>> {
  if (!productIds.length) return new Map();
  const rows = await repositoryQueries(db)
    .select({
      productId: browserProductEvidence.productId,
      url: browserProductEvidence.url,
    })
    .from(browserProductEvidence)
    .where(
      and(
        eq(browserProductEvidence.ledgerPartyId, member.ledgerPartyId),
        inArray(browserProductEvidence.productId, [...productIds] as never),
      ),
    )
    .orderBy(desc(browserProductEvidence.observedAt));
  const out = new Map<string, string[]>();
  for (const row of rows)
    out.set(row.productId, [...(out.get(row.productId) ?? []), row.url]);
  return out;
}

/**
 * Live Products this member's browser saw at these Vendors under a listing
 * URL or a Vendor-scoped SKU. A SKU is compared only within the page's Vendor
 * (and its sibling retailers), never across stores or members.
 */
export async function productsByEvidence(
  db: Database,
  member: CaptureMember,
  vendorIds: readonly VendorId[],
  input: { urls: readonly string[]; skus: readonly string[] },
): Promise<string[]> {
  const urls = input.urls
    .map(verifiedPageUrl)
    .filter((url): url is string => url !== null);
  if (!vendorIds.length || (!urls.length && !input.skus.length)) return [];
  const rows = await repositoryQueries(db)
    .selectDistinct({ productId: browserProductEvidence.productId })
    .from(browserProductEvidence)
    .innerJoin(
      product,
      and(
        eq(product.id, browserProductEvidence.productId),
        isNull(product.deletedAt),
      ),
    )
    .where(
      and(
        eq(browserProductEvidence.ledgerPartyId, member.ledgerPartyId),
        inArray(browserProductEvidence.vendorId, [...vendorIds]),
        or(
          urls.length ? inArray(browserProductEvidence.url, urls) : undefined,
          input.skus.length
            ? inArray(browserProductEvidence.sku, [...input.skus])
            : undefined,
        ),
      ),
    )
    .limit(3);
  return rows.map((row) => row.productId);
}
