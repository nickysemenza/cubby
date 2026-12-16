import { entitySchema } from "@cubby/schemas/entity";
import { parseEntityId } from "@cubby/schemas/identifiers";
import { sql, and, inArray } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";

import { normalizeSearchText } from "~/lib/search-normalization";
import type { Database, DrizzleTransaction } from "~/server/db";
import { unwrapDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { shipment as searchTableshipment } from "~/server/db/schema";
import { shipment } from "~/server/db/schema";
import { storedKeywords } from "~/server/generic/search/repo/search-read-port";
import type {
  EmbeddingLoadOptions,
  SearchableEntityText,
  SearchReadPort,
} from "~/server/generic/search/repo/search-read-port";

const loadEmbeddingText = async (
  db: Database | DrizzleTransaction,
  options: EmbeddingLoadOptions = {},
): Promise<SearchableEntityText[]> => {
  const query = unwrapDb(db)
    .select({
      id: shipment.id,
      name: shipment.name,
      trackingNumber: shipment.trackingNumber,
      notes: shipment.notes,
    })
    .from(shipment)
    .where(
      and(
        notDeleted(shipment),
        options.ids?.length
          ? inArray(
              shipment.id,
              options.ids.map((id) => parseEntityId("shipment", id)),
            )
          : undefined,
      ),
    );
  const rows =
    options.limit == null ? await query : await query.limit(options.limit);
  return rows.map((row) => ({
    entityKind: "shipment",
    entityId: row.id,
    embeddingText: normalizeSearchText(
      [row.name, row.trackingNumber, row.notes].filter(Boolean).join(" "),
    ),
  }));
};
export const shipmentSearch = {
  document: ({ types, requested, bounded }) => sql`
      SELECT ${entitySchema.enum.shipment}, s.id::text, s.shortcode, s.name, s."trackingNumber",
        s.purpose, ARRAY[]::text[], ${storedKeywords("shipment", "s")}
      FROM "Shipment" s WHERE ${notDeleted(alias(searchTableshipment, "s"))} AND ${entitySchema.enum.shipment} IN (${types}) AND ${requested?.match({ entity: "shipment", id: sql`s.id` }) ?? sql`TRUE`} AND ${bounded(sql`s."createdAt"`)}`,
  embedding: loadEmbeddingText,
} satisfies SearchReadPort;
