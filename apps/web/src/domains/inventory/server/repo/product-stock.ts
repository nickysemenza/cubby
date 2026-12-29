import type { ProductId } from "@cubby/schemas/identifiers";
import { and, asc, eq } from "drizzle-orm";

import { stockOnly } from "~/server/db/computed/inventory-placement";
import { type Database } from "~/server/db/database";
import { notDeleted } from "~/server/db/helpers/predicates";
import { repositoryQueries as getDb } from "~/server/db/repository-access.boundary";
import { inventoryEntry, location, product } from "~/server/db/retained-tables";

/** Live stock rows of one Product with their shelf, oldest first. */
export async function listProductStock(db: Database, productId: ProductId) {
  return await getDb(db)
    .select({
      shortcode: inventoryEntry.shortcode,
      locationShortcode: location.shortcode,
      locationName: location.name,
      value: inventoryEntry.amountValue,
      unit: inventoryEntry.amountUnit,
    })
    .from(inventoryEntry)
    .innerJoin(location, eq(location.id, inventoryEntry.locationId))
    .where(
      and(
        eq(inventoryEntry.productId, productId),
        stockOnly(),
        notDeleted(inventoryEntry),
        notDeleted(location),
      ),
    )
    .orderBy(asc(inventoryEntry.createdAt));
}

/** `1` marks a one-of-a-kind Product; `null` when unset or the Product is gone. */
export async function getProductExpectedQuantity(
  db: Database,
  productId: ProductId,
): Promise<number | null> {
  const [row] = await getDb(db)
    .select({ expectedQuantity: product.expectedQuantity })
    .from(product)
    .where(eq(product.id, productId));
  return row?.expectedQuantity ?? null;
}
