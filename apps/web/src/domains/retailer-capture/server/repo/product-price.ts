import { normalizeBrowserDomain } from "@cubby/schemas/browser-companion";
import type { ProductId, VendorId } from "@cubby/schemas/identifiers";
import { and, desc, eq, inArray, isNull, or, sql, type SQL } from "drizzle-orm";

import { loadProductPriceFacts } from "~/domains/product/server/repo/pricing";
import type { Database } from "~/server/db";
import { textArrayParam } from "~/server/db/helpers/array-param";
import { notDeleted } from "~/server/db/helpers/predicates";
import { outer } from "~/server/db/helpers/related";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { auditLog, price, product } from "~/server/db/schema";

import { vendorDomainsOf } from "../policy/browser-policy";
import { claimsWholeHost, ownStoreDomain } from "../policy/domain-scope";
import type { CaptureMember } from "./grants";
import {
  resolveStoreVendor,
  type StoreResolution,
  type StoreVendor,
} from "./store-resolver";

/** Host of a plain http(s) URL without credentials when it passes `ownStoreDomain`. */
function ownStorePageHost(pageUrl: string): string | null {
  const parsed = URL.parse(pageUrl);
  if (
    !parsed ||
    (parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
    parsed.username ||
    parsed.password
  )
    return null;
  const host = normalizeBrowserDomain(parsed.hostname);
  return host && ownStoreDomain(host) ? host : null;
}

/**
 * The Vendor every Price from `host` belongs to: the store resolver's answer
 * when that Vendor claims the whole host, a null `vendor` when none is recorded
 * yet, or null when Cubby cannot tell.
 */
async function hostSeller(
  db: Database,
  member: CaptureMember,
  host: string,
  known?: StoreResolution,
): Promise<{ vendor: StoreVendor | null } | null> {
  const store = known ?? (await resolveStoreVendor(db, member, host));
  if (store.kind === "unknown") return { vendor: null };
  return store.kind === "resolved" &&
    claimsWholeHost(host, {
      ...store.vendor,
      explicitDomains: vendorDomainsOf({ ...store.vendor, website: null }),
    })
    ? { vendor: store.vendor }
    : null;
}

/**
 * Whose seller-less Prices a clip of this page may fill: the page's host, plus
 * its canonical host when that is the same site and has the same seller. A
 * null `vendor` is a store the clip has yet to create. The "Add store" button
 * and the write both ask here, so they cannot disagree. `known` is the page
 * host's store when the caller has just resolved it.
 */
export async function sellerScope(
  db: Database,
  member: CaptureMember,
  pageUrl: string,
  canonicalUrl: string | undefined,
  known?: StoreResolution,
): Promise<{ vendor: StoreVendor | null; hosts: string[] } | null> {
  const host = ownStorePageHost(pageUrl);
  const seller = host && (await hostSeller(db, member, host, known));
  if (!host || !seller) return null;
  const canonical = canonicalUrl ? ownStorePageHost(canonicalUrl) : null;
  if (
    canonical &&
    canonical !== host &&
    ownStoreDomain(canonical) === ownStoreDomain(host)
  ) {
    const other = await hostSeller(db, member, canonical);
    if (other && other.vendor?.vendorId === seller.vendor?.vendorId)
      return { ...seller, hosts: [host, canonical] };
  }
  return { ...seller, hosts: [host] };
}

/**
 * Live seller-less Prices whose http(s) sourceUrl is on one of `hosts`
 * (`www.` ignored) and whose seller was not deliberately cleared.
 */
export function sellerlessPriceFrom(hosts: readonly string[]): SQL | undefined {
  const lowerUrl = sql`lower(${price.sourceUrl})`;
  const sourceHost = sql`split_part(split_part(split_part(split_part(${lowerUrl}, '://', 2), '/', 1), '?', 1), '#', 1)`;
  return and(
    notDeleted(price),
    isNull(price.vendorId),
    or(
      sql`starts_with(${lowerUrl}, 'https://')`,
      sql`starts_with(${lowerUrl}, 'http://')`,
    ),
    sql`${sourceHost} = ANY(${textArrayParam(hosts.flatMap((host) => [host, `www.${host}`]))})`,
    sql`NOT EXISTS (
      SELECT 1 FROM ${auditLog} al
      WHERE al."entityKind" = ${"price"}
        AND al."entityId" = ${price.id}
        AND al."action" = ${"update"}
        AND al."changes"->'vendorId'->'to' = 'null'::jsonb
    )`,
  );
}

/**
 * The latest real price of one item of this Product at a store: sold by
 * `vendorId`, or seller-less on one of its `hosts`. It is `lasting` when a clip
 * is what ties it to the store, being seller-less still or filled by a clip
 * last: seeing it again adds nothing. One observed with its seller lasts a day.
 *
 * With neither, as on a marketplace or a host several Vendors tie for, the
 * listing speaks only for itself: seller-less Prices from exactly these `urls`.
 */
export async function latestStorePrice(
  db: Database,
  productId: ProductId,
  {
    vendorId,
    hosts,
    urls,
  }: { vendorId: VendorId | null; hosts: string[]; urls: string[] },
) {
  const [latest] = await repositoryQueries(db)
    .select({
      price: price.price,
      seenOn: price.seenOn,
      lasting: sql<boolean>`${outer(price.vendorId)} IS NULL OR COALESCE((
        SELECT al."writeSource" = ${"capture"} FROM ${auditLog} al
        WHERE al."entityKind" = ${"price"}
          AND al."entityId" = ${outer(price.id)}
          AND al."changes" ? 'vendorId'
        ORDER BY al."createdAt" DESC
        LIMIT 1
      ), false)`,
    })
    .from(price)
    .where(
      and(
        eq(price.productId, productId),
        eq(price.estimated, false),
        eq(price.amountValue, 1),
        eq(price.amountUnit, "each"),
        notDeleted(price),
        or(
          vendorId ? eq(price.vendorId, vendorId) : undefined,
          vendorId || hosts.length
            ? sellerlessPriceFrom(hosts)
            : and(isNull(price.vendorId), inArray(price.sourceUrl, urls)),
        ),
      ),
    )
    .orderBy(desc(price.seenOn), desc(price.createdAt), desc(price.id))
    .limit(1);
  return latest;
}

/** What Cubby can say of a Product's price; a service is charged for, never priced. */
export async function productPriceState(
  db: Database,
  id: ProductId,
): Promise<"known" | "missing" | "service"> {
  const rows = await repositoryQueries(db)
    .select({ id: product.id })
    .from(product)
    .where(and(eq(product.id, id), notDeleted(product)));
  const facts = (await loadProductPriceFacts(db, rows)).get(id);
  if (facts?.evidence.service) return "service";
  return facts?.value === null ? "missing" : "known";
}
