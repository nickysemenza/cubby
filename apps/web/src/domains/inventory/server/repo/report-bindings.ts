import { eq } from "drizzle-orm";

import { loadInventoryShelfCare } from "~/domains/inventory/server/repo/inventory-shelf-care";
import { formatDisplayQuantity } from "~/lib/quantity-presentation-core";
import { getDb } from "~/server/db/helpers/core";
import { inventoryEntry } from "~/server/db/schema";
import { reportBuilder } from "~/server/generic/entity-report/repo/dependency";
import { resolveLiveShortcode } from "~/server/generic/shortcode/repo/shortcode-resolver";

import { isPieceStock } from "./inventory-shelf-care-plan";

export const reportBindings = {
  "inventory.operator": reportBuilder(async (db, code) => {
    const id = await resolveLiveShortcode(db, code, "inventory");
    if (!id) return [];
    const [care, [stock]] = await Promise.all([
      loadInventoryShelfCare(db, [id]),
      getDb(db)
        .select({ unit: inventoryEntry.amountUnit })
        .from(inventoryEntry)
        .where(eq(inventoryEntry.id, id)),
    ]);
    const groups = care.get(id)?.groups;
    if (!groups?.length || !stock) return [];
    return [
      {
        kind: "stats",
        title: "Stock tags",
        figures: groups.map(({ tags, quantity }) =>
          isPieceStock(quantity, stock.unit)
            ? { label: tags.join(" · "), value: quantity, format: "count" }
            : {
                label: tags.join(" · "),
                value: null,
                format: "text",
                text: formatDisplayQuantity(quantity, stock.unit),
              },
        ),
      },
    ];
  }),
};
