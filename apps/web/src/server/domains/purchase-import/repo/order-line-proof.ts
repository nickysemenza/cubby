/**
 * Live, zero-LLM proof for one order line: its structured identity (brand,
 * model, color, size, typed identifiers) and the Products the whole live
 * catalog proves it to be (`findProvenProducts`). Import prepare/commit, the
 * Pi write gate, the purchase writer and retained reconsideration all read
 * proof through here so they agree on what "proven" means.
 */
import {
  parseEntityId,
  type ProductId,
  type VendorId,
} from "@cubby/schemas/identifiers";
import type { ExtractedPurchaseLine } from "@cubby/schemas/purchase-import";
import { and, eq, inArray, sql } from "drizzle-orm";

import type { Database } from "~/server/db";
import { getDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { entityExternalId, product, vendor } from "~/server/db/schema";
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

/**
 * Products the live catalog proves for many order lines of one seller: the
 * seller is read once and each distinct line identity is looked up once. Only
 * a unique winner binds a line, and any other live Product holding one of the
 * line's identifier values (under any identifier kind, such as an ASIN also
 * filed as a retailer SKU) blocks it. `blockedLineIndexes` names the lines
 * the catalog could not settle (an ambiguous proof or a contested winner), so
 * a caller never creates another Product for them.
 */
export async function resolveProvenOrderLineProducts(
  db: Database,
  lines: readonly {
    lineIndex: number;
    line: Parameters<typeof extractOrderLineStructuredIdentity>[1] &
      Pick<ExtractedPurchaseLine, "fit">;
  }[],
  seller: SellerVendorRef | null,
): Promise<{
  matches: Map<number, ProductId>;
  blockedLineIndexes: Set<number>;
}> {
  const lookups = new Map<string, Promise<ProvenProductLookup>>();
  const blockedLineIndexes = new Set<number>();
  const winners: {
    lineIndex: number;
    productId: ProductId;
    values: string[];
  }[] = [];
  for (const { lineIndex, line } of lines) {
    const identity = await extractOrderLineStructuredIdentity(db, line, seller);
    const query = orderLineProvenQuery(line, identity);
    const key = JSON.stringify(query);
    let lookup = lookups.get(key);
    if (!lookup) {
      lookup = findProvenProducts(db, query);
      lookups.set(key, lookup);
    }
    const { status, winner } = await lookup;
    if (status === "ambiguous") blockedLineIndexes.add(lineIndex);
    if (status !== "unique" || !winner) continue;
    winners.push({
      lineIndex,
      productId: winner.productId,
      values: [
        ...(query.gtins ?? []),
        ...(query.asins ?? []),
        ...(query.manufacturerParts ?? []).map((id) => id.externalId),
        ...(query.issuerSkus ?? []).map((id) => id.externalId),
      ].map((value) => value.toUpperCase()),
    });
  }
  const values = [...new Set(winners.flatMap((entry) => entry.values))];
  const owners = values.length
    ? await getDb(db)
        .select({
          productId: entityExternalId.entityId,
          value: sql<string>`upper(${entityExternalId.externalId})`,
        })
        .from(entityExternalId)
        .innerJoin(
          product,
          and(eq(product.id, entityExternalId.entityId), notDeleted(product)),
        )
        .where(
          and(
            eq(entityExternalId.entityKind, "product"),
            notDeleted(entityExternalId),
            inArray(sql`upper(${entityExternalId.externalId})`, values),
          ),
        )
    : [];
  const matches = new Map<number, ProductId>();
  for (const { lineIndex, productId, values: own } of winners) {
    const contested = owners.some(
      (owner) => own.includes(owner.value) && owner.productId !== productId,
    );
    if (contested) blockedLineIndexes.add(lineIndex);
    else matches.set(lineIndex, productId);
  }
  return { matches, blockedLineIndexes };
}

/** The lines `resolveProvenOrderLineProducts` binds, by line index. */
export async function provenOrderLineProducts(
  db: Database,
  lines: Parameters<typeof resolveProvenOrderLineProducts>[1],
  seller: SellerVendorRef | null,
): Promise<Map<number, ProductId>> {
  return (await resolveProvenOrderLineProducts(db, lines, seller)).matches;
}
