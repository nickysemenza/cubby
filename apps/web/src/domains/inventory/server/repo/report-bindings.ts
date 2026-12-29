import { and, count, eq } from "drizzle-orm";

import { loadInventoryShelfCare } from "~/domains/inventory/server/repo/inventory-shelf-care";
import { formatDisplayQuantity } from "~/lib/quantity-presentation-core";
import { getDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import {
  entityLink,
  inventoryEntry,
  inventorySet,
  ledgerParty,
} from "~/server/db/schema";
import { liveLinks } from "~/server/generic/entity-links/repo/entity-links";
import { reportBuilder } from "~/server/generic/entity-report/repo/dependency";
import { resolveLiveShortcode } from "~/server/generic/shortcode/repo/shortcode-resolver";

import { isPieceStock } from "./inventory-shelf-care-plan";

export const reportBindings = {
  "inventorySet.operator": reportBuilder(async (db, code) => {
    const [look] = await getDb(db)
      .select({
        author: ledgerParty.name,
        pieces: count(entityLink.id),
        image: inventorySet.inspirationImageId,
      })
      .from(inventorySet)
      .innerJoin(ledgerParty, eq(ledgerParty.id, inventorySet.authorMemberId))
      .leftJoin(
        entityLink,
        and(
          eq(entityLink.fromEntityId, inventorySet.id),
          liveLinks("inventorySetProduct"),
        ),
      )
      .where(and(eq(inventorySet.shortcode, code), notDeleted(inventorySet)))
      .groupBy(inventorySet.id, ledgerParty.name);
    return look
      ? [
          {
            kind: "stats",
            title: "Saved look",
            figures: [
              {
                label: "Author",
                value: null,
                format: "text",
                text: look.author,
              },
              {
                label: "Product variants",
                value: look.pieces,
                format: "count",
              },
              {
                label: "Inspiration photo",
                value: null,
                format: "text",
                text: look.image ? "Shared by author" : "None shared",
              },
            ],
          },
        ]
      : [];
  }),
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
