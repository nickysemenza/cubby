import { entitySchema } from "@cubby/schemas/entity";
import { parseEntityId } from "@cubby/schemas/identifiers";
import { sql, and, inArray } from "drizzle-orm";
import type { PgTable } from "drizzle-orm/pg-core";
import { alias } from "drizzle-orm/pg-core";

import { normalizeSearchText } from "~/lib/search-normalization";
import type { Database, DrizzleTransaction } from "~/server/db";
import { notDeleted } from "~/server/db/helpers/predicates";
import { relationalSql } from "~/server/db/helpers/relational-sql";
import { getRelationalDb } from "~/server/db/relational";
import { shipment as searchTableshipment } from "~/server/db/schema";
import { shipment } from "~/server/db/schema";
import { withOptionalLimit } from "~/server/generic/embedding/repo/embedding-load-options";
import type {
  EmbeddingLoadOptions,
  SearchableEntityText,
  SearchReadPort,
} from "~/server/generic/search/repo/search-read-port";

const loadEmbeddingText = async (
  db: Database | DrizzleTransaction,
  options: EmbeddingLoadOptions = {},
): Promise<SearchableEntityText[]> => {
  const rows = await getRelationalDb(db).query.shipment.findMany(
    withOptionalLimit(
      {
        columns: { id: true, name: true, trackingNumber: true, notes: true },
        where: {
          RAW: (table: PgTable) =>
            relationalSql(
              table,
              and(
                notDeleted(shipment),
                options.ids?.length
                  ? inArray(
                      shipment.id,
                      options.ids.map((id) => parseEntityId("shipment", id)),
                    )
                  : undefined,
              ),
            ),
        },
      },
      options.limit,
    ),
  );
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
        s.purpose, ARRAY[]::text[], ARRAY[s.notes]::text[]
      FROM "Shipment" s WHERE ${notDeleted(alias(searchTableshipment, "s"))} AND ${entitySchema.enum.shipment} IN (${types}) AND ${requested?.match({ entity: "shipment", id: sql`s.id` }) ?? sql`TRUE`} AND ${bounded(sql`s."createdAt"`)}`,
  embedding: loadEmbeddingText,
} satisfies SearchReadPort;
