import { entitySchema } from "@cubby/schemas/entity";
import { parseEntityId } from "@cubby/schemas/identifiers";
import { sql, and, inArray } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";

import type { Database, DrizzleTransaction } from "~/server/db";
import { unwrapDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { vendor as searchTablevendor } from "~/server/db/schema";
import { vendor } from "~/server/db/schema";
import { buildVendorEmbeddingText } from "~/server/generic/embedding/repo/semantic/text";
import { storedKeywords } from "~/server/generic/search/repo/search-read-port";
import type {
  EmbeddingLoadOptions,
  SearchableEntityText,
  SearchReadPort,
} from "~/server/generic/search/repo/search-read-port";

async function loadEmbeddingText(
  db: Database | DrizzleTransaction,
  options: EmbeddingLoadOptions = {},
): Promise<SearchableEntityText[]> {
  const query = unwrapDb(db)
    .select({
      id: vendor.id,
      name: vendor.name,
      website: vendor.website,
      notes: vendor.notes,
    })
    .from(vendor)
    .where(
      and(
        notDeleted(vendor),
        options.ids?.length
          ? inArray(
              vendor.id,
              options.ids.map((id) => parseEntityId("vendor", id)),
            )
          : undefined,
      ),
    );
  const rows =
    options.limit == null ? await query : await query.limit(options.limit);
  return rows.map((row) => ({
    entityKind: "vendor",
    entityId: row.id,
    embeddingText: buildVendorEmbeddingText(row),
  }));
}
export const vendorSearch = {
  document: ({ types, requested, bounded }) => sql`
      SELECT ${entitySchema.enum.vendor}, v."id"::text, v."shortcode", v."name", v."website", NULL, ARRAY[]::text[], ${storedKeywords("vendor", "v")}
      FROM "Vendor" v WHERE ${notDeleted(alias(searchTablevendor, "v"))} AND ${entitySchema.enum.vendor} IN (${types}) AND ${requested?.match({ entity: "vendor", id: sql`v."id"` }) ?? sql`TRUE`} AND ${bounded(sql`v."createdAt"`)}`,
  embedding: loadEmbeddingText,
} satisfies SearchReadPort;
