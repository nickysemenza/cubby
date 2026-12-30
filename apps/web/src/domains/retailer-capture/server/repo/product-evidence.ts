import {
  browserHostMatchesDomain,
  normalizeBrowserDomain,
} from "@cubby/schemas/browser-companion";
import type {
  LedgerPartyId,
  ProductId,
  VendorId,
} from "@cubby/schemas/identifiers";
import { verifiedPageUrl } from "@cubby/schemas/values/safe-page-url";
import { and, asc, desc, eq, inArray, isNull, ne, or, sql } from "drizzle-orm";

import { siblingRetailerDomains } from "~/domains/purchase-money/server/policy/sibling-retailers";
import type { Database } from "~/server/db";
import { browserProductEvidence } from "~/server/db/browser-companion-schema";
import { notDeleted } from "~/server/db/helpers/predicates";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { entityExternalId } from "~/server/db/schema";
import { product } from "~/server/generated/identity-storage-tables.gen";

import type { CaptureMember } from "./grants";
import type { StoreVendor } from "./store-resolver";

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

/**
 * Whose listing this address is, whichever store it is saved under. One that
 * nobody has is `free`, unless the Product has another listing at this store.
 */
export async function listingHeldBy(
  db: Database,
  member: Pick<CaptureMember, "ledgerPartyId">,
  vendor: Pick<
    StoreVendor,
    "website" | "browserDomains" | "domains" | "vendorIds"
  >,
  productId: string,
  url: string,
): Promise<"own" | "free" | "other_product" | "other_listing"> {
  const { rows } = await repositoryQueries(db).execute<{
    productId: string;
    url: string;
    vendorId: VendorId | null;
  }>(sql`
    SELECT held.* FROM (
      SELECT x."entityId" AS "productId", x.url, source."vendorId"
      FROM "EntityExternalId" x
      LEFT JOIN "ExternalSource" source ON source.slug = x.source
      WHERE ${notDeleted("x")} AND x.url IS NOT NULL
      UNION ALL
      SELECT "productId", url, "vendorId" FROM "BrowserProductEvidence"
      WHERE "ledgerPartyId" = ${member.ledgerPartyId}
    ) held JOIN "Product" item ON item.id = held."productId"
    WHERE ${notDeleted("item")}`);
  const holders = rows.filter((row) => verifiedPageUrl(row.url) === url);
  if (holders.some((row) => row.productId !== productId))
    return "other_product";
  if (holders.length) return "own";
  const domains = [...vendor.domains, ...siblingRetailerDomains(vendor)];
  const isHere = (row: (typeof rows)[number]) => {
    if (row.vendorId && vendor.vendorIds.includes(row.vendorId)) return true;
    const host = normalizeBrowserDomain(row.url) ?? "";
    return domains.some((domain) => browserHostMatchesDomain(host, domain));
  };
  return rows.some((row) => row.productId === productId && isHere(row))
    ? "other_listing"
    : "free";
}

/** Only SKU evidence for this listing can contradict a submitted listing SKU. */
export async function listingSkuConflict(
  db: Database,
  member: CaptureMember,
  input: { vendorId: VendorId; productId: ProductId; url: string; sku: string },
) {
  const q = repositoryQueries(db);
  const [observed] = await q
    .select({ id: browserProductEvidence.id })
    .from(browserProductEvidence)
    .where(
      and(
        eq(browserProductEvidence.ledgerPartyId, member.ledgerPartyId),
        eq(browserProductEvidence.vendorId, input.vendorId),
        eq(browserProductEvidence.productId, input.productId),
        eq(browserProductEvidence.url, input.url),
        ne(browserProductEvidence.sku, input.sku),
      ),
    )
    .limit(1);
  if (observed) return true;
  const [catalog] = await q
    .select({ id: entityExternalId.id })
    .from(entityExternalId)
    .where(
      and(
        eq(entityExternalId.entityId, input.productId),
        notDeleted(entityExternalId),
        eq(entityExternalId.kind, "retailer_sku"),
        eq(entityExternalId.url, input.url),
        ne(entityExternalId.externalId, input.sku),
      ),
    )
    .limit(1);
  return !!catalog;
}

/**
 * Live Products this member's browser saw under a listing URL at the page's
 * Vendor family (`vendorIds`, siblings included), or under a SKU at exactly
 * the page's own Vendor (`exactVendorIds`): a sibling retailer's identical
 * SKU names another item, so a SKU is never compared across stores, sibling
 * or not, or across members.
 */
export async function productsByEvidence(
  db: Database,
  member: CaptureMember,
  scope: {
    vendorIds: readonly VendorId[];
    exactVendorIds: readonly VendorId[];
  },
  input: { urls: readonly string[]; skus: readonly string[] },
): Promise<string[]> {
  const urls = input.urls
    .map(verifiedPageUrl)
    .filter((url): url is string => url !== null);
  const skus = scope.exactVendorIds.length ? input.skus : [];
  const byUrl = scope.vendorIds.length ? urls : [];
  if (!byUrl.length && !skus.length) return [];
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
        or(
          byUrl.length
            ? and(
                inArray(browserProductEvidence.vendorId, [...scope.vendorIds]),
                inArray(browserProductEvidence.url, byUrl),
              )
            : undefined,
          skus.length
            ? and(
                inArray(browserProductEvidence.vendorId, [
                  ...scope.exactVendorIds,
                ]),
                inArray(browserProductEvidence.sku, [...skus]),
              )
            : undefined,
        ),
      ),
    )
    .limit(3);
  return rows.map((row) => row.productId);
}

/** The same evidence drives the Run's origins, its MCP pages and each
 * subsequent navigation check. Keep ties stable for continuation hashes. */
export function repairProductSources(
  db: Database,
  memberId: LedgerPartyId,
  productId: ProductId,
  requestedUrl?: string,
) {
  const q = repositoryQueries(db);
  const external = q
    .select({
      provider: entityExternalId.source,
      externalId: entityExternalId.externalId,
      url: entityExternalId.url,
    })
    .from(entityExternalId)
    .where(
      and(
        eq(entityExternalId.entityId, productId),
        eq(entityExternalId.entityKind, "product"),
        notDeleted(entityExternalId),
        requestedUrl
          ? or(
              eq(entityExternalId.url, requestedUrl),
              sql`starts_with(${entityExternalId.url}, ${requestedUrl + "#"})`,
              new URL(requestedUrl).pathname === "/" &&
                requestedUrl.endsWith("/")
                ? eq(entityExternalId.url, requestedUrl.slice(0, -1))
                : undefined,
            )
          : undefined,
      ),
    )
    .orderBy(asc(entityExternalId.id));
  return Promise.all([
    requestedUrl ? external.limit(1).execute() : external.execute(),
    q
      .select({
        url: browserProductEvidence.url,
        vendorId: browserProductEvidence.vendorId,
      })
      .from(browserProductEvidence)
      .where(
        and(
          eq(browserProductEvidence.ledgerPartyId, memberId),
          eq(browserProductEvidence.productId, productId),
          requestedUrl
            ? eq(browserProductEvidence.url, requestedUrl)
            : undefined,
        ),
      )
      .orderBy(
        desc(browserProductEvidence.observedAt),
        asc(browserProductEvidence.id),
      ),
  ]);
}
