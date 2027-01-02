import { entitySchema } from "@cubby/schemas/entity";
import { sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";

import type { Database, DrizzleTransaction } from "~/server/db";
import { unwrapDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { vendor } from "~/server/db/schema";
import { buildVendorEmbeddingText } from "~/server/generic/embedding/repo/semantic/text";
import { storedKeywords } from "~/server/generic/search/repo/search-read-port";
import type {
  EmbeddingLoadOptions,
  SearchableEntityText,
  SearchReadPort,
} from "~/server/generic/search/repo/search-read-port";
import { searchReadRows } from "~/server/generic/search/repo/search-read-rows";

async function loadEmbeddingText(
  db: Database | DrizzleTransaction,
  options: EmbeddingLoadOptions = {},
): Promise<SearchableEntityText[]> {
  return searchReadRows({
    entity: "vendor",
    table: vendor,
    options,
    query: unwrapDb(db)
      .select({
        id: vendor.id,
        name: vendor.name,
        website: vendor.website,
        notes: vendor.notes,
      })
      .from(vendor),
    toEmbeddingText: buildVendorEmbeddingText,
  });
}
export const vendorSearch = {
  document: ({ types, requested, bounded }) => sql`
      SELECT ${entitySchema.enum.vendor}, v."id"::text, v."shortcode", v."name", v."website", NULL, ARRAY[]::text[], ${storedKeywords("vendor", "v")}
      FROM "Vendor" v WHERE ${notDeleted(alias(vendor, "v"))} AND ${entitySchema.enum.vendor} IN (${types}) AND ${requested?.match({ entity: "vendor", id: sql`v."id"` }) ?? sql`TRUE`} AND ${bounded(sql`v."createdAt"`)}`,
  embedding: loadEmbeddingText,
} satisfies SearchReadPort;
