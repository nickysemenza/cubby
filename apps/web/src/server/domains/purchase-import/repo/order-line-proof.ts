/**
 * Live, zero-LLM proof for one order line: its structured identity (brand,
 * model, color, size, typed identifiers) and the Products the whole live
 * catalog proves it to be (`findProvenProducts`). Import prepare/commit, the
 * Pi write gate, the purchase writer and retained reconsideration all read
 * proof through here so they agree on what "proven" means.
 */
import { parseEntityId, type VendorId } from "@cubby/schemas/identifiers";
import type { ExtractedPurchaseLine } from "@cubby/schemas/purchase-import";
import { and, eq, inArray } from "drizzle-orm";

import type { Database } from "~/server/db";
import { getDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { vendor } from "~/server/db/schema";
import {
  extractOrderLineStructuredIdentity,
  findProvenProducts,
  type OrderLineStructuredIdentity,
  type ProvenProductLookup,
  type ProvenProductQuery,
  type SellerVendorRef,
} from "~/server/domains/product/repo/proven-identity";

/** Live seller Vendors by id, with the issuer source each one's SKUs use. */
export async function loadSellerVendors(
  db: Database,
  vendorIds: readonly string[],
): Promise<Map<string, Omit<SellerVendorRef, "issuerSource">>> {
  const ids = [...new Set(vendorIds)].map((id) => parseEntityId("vendor", id));
  if (!ids.length) return new Map();
  const rows = await getDb(db)
    .select({ id: vendor.id, name: vendor.name, aliases: vendor.aliases })
    .from(vendor)
    .where(and(inArray(vendor.id, ids), notDeleted(vendor)));
  return new Map(rows.map((row) => [row.id, row]));
}

/** One live seller Vendor, or null when it is gone. */
export async function loadSellerVendor(
  db: Database,
  vendorId: VendorId | string,
  issuerSource?: string | null,
): Promise<SellerVendorRef | null> {
  const [row] = await getDb(db)
    .select({ id: vendor.id, name: vendor.name, aliases: vendor.aliases })
    .from(vendor)
    .where(
      and(eq(vendor.id, parseEntityId("vendor", vendorId)), notDeleted(vendor)),
    )
    .limit(1);
  return row ? { ...row, issuerSource: issuerSource || null } : null;
}

/** The catalog query an order line's structured identity proves against. */
export function orderLineProvenQuery(
  line: Pick<ExtractedPurchaseLine, "title" | "fit">,
  identity: OrderLineStructuredIdentity,
): ProvenProductQuery {
  return {
    name: line.title,
    brandId: identity.brandId,
    brandName: identity.brandName,
    model: identity.model,
    color: identity.color,
    size: identity.size,
    sizeSystem: identity.sizeSystem,
    fit: line.fit ?? null,
    gtins: identity.gtins,
    asins: identity.asins,
    manufacturerParts: identity.manufacturerParts,
    issuerSkus: identity.issuerSkus,
  };
}

/** The line's structured identity and every live Product proven to be it. */
export async function proveOrderLine(
  db: Database,
  line: ExtractedPurchaseLine,
  seller: SellerVendorRef | null,
): Promise<{
  identity: OrderLineStructuredIdentity;
  lookup: ProvenProductLookup;
}> {
  const identity = await extractOrderLineStructuredIdentity(db, line, seller);
  const lookup = await findProvenProducts(
    db,
    orderLineProvenQuery(line, identity),
  );
  return { identity, lookup };
}
