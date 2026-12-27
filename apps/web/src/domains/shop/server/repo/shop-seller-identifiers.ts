import { and, eq, or } from "drizzle-orm";

import type { Database } from "~/server/db";
import { getDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { entityExternalId, shopOrder, vendor } from "~/server/db/schema";

type ShopOrderRow = typeof shopOrder.$inferSelect;

/** The Vendors that already own this Shop seller's stable identifiers. */
export async function readShopSellerIdentifiers(
  db: Database,
  row: Pick<ShopOrderRow, "shopifyShopId" | "myshopifyDomain">,
) {
  const ids = [
    ...(row.shopifyShopId
      ? [{ kind: "shopify_shop_id" as const, value: row.shopifyShopId }]
      : []),
    ...(row.myshopifyDomain
      ? [{ kind: "shopify_domain" as const, value: row.myshopifyDomain }]
      : []),
  ];
  const known = ids.length
    ? await getDb(db)
        .select({
          id: vendor.id,
          kind: entityExternalId.kind,
          value: entityExternalId.externalId,
        })
        .from(entityExternalId)
        .innerJoin(vendor, eq(vendor.id, entityExternalId.entityId))
        .where(
          and(
            notDeleted(entityExternalId),
            notDeleted(vendor),
            eq(entityExternalId.entityKind, "vendor"),
            eq(entityExternalId.source, "shopify"),
            or(
              row.shopifyShopId
                ? and(
                    eq(entityExternalId.kind, "shopify_shop_id"),
                    eq(entityExternalId.externalId, row.shopifyShopId),
                  )
                : undefined,
              row.myshopifyDomain
                ? and(
                    eq(entityExternalId.kind, "shopify_domain"),
                    eq(entityExternalId.externalId, row.myshopifyDomain),
                  )
                : undefined,
            ),
          ),
        )
    : [];
  return { ids, known };
}
