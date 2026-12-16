import { and, eq, sql } from "drizzle-orm";

import { notDeleted } from "~/server/db/helpers/predicates";
import { inventoryEntry, location, product } from "~/server/db/schema";
import { recordWorkSource } from "~/server/generic/work-queue/repo/record-source";

export const inventoryLocationWorkSource = recordWorkSource({
  id: "inventory-unknown-location",
  entity: "inventory",
  family: "execution",
  executor: "human",
  inputLabel: "Inventory parked in Unknown",
  reason: "Confirm where this stock belongs and move its inventory entry.",
  read: () => ({
    from: sql`${inventoryEntry}
      JOIN ${location} ON ${location.id} = ${inventoryEntry.locationId} AND ${notDeleted(location)}
      JOIN ${product} ON ${product.id} = ${inventoryEntry.productId} AND ${notDeleted(product)}`,
    eligible: and(
      notDeleted(inventoryEntry),
      eq(inventoryEntry.placement, "stock"),
      eq(location.name, "Unknown"),
    ),
    columns: {
      id: sql`${inventoryEntry.shortcode}`,
      name: sql`${product.name}`,
      shared: true,
    },
  }),
});
