import { entitySchema } from "@cubby/schemas/entity";
import { parseEntityId } from "@cubby/schemas/identifiers";
import { sql, and, eq, inArray } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";

import type { Database, DrizzleTransaction } from "~/server/db";
import { unwrapDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { uuidArrayParam } from "~/server/db/helpers/query";
import {
  vendor as searchTablevendor,
  purchase as searchTablepurchase,
} from "~/server/db/schema";
import { purchase, vendor } from "~/server/db/schema";
import { buildPurchaseEmbeddingText } from "~/server/generic/embedding/repo/semantic/text";
import type {
  EmbeddingLoadOptions,
  SearchableEntityText,
  SearchReadPort,
} from "~/server/generic/search/repo/search-read-port";
import { liveAliasSql } from "~/server/lib/live-row";

async function loadEmbeddingText(
  db: Database | DrizzleTransaction,
  options: EmbeddingLoadOptions = {},
): Promise<SearchableEntityText[]> {
  const query = unwrapDb(db)
    .select({
      id: purchase.id,
      vendorName: vendor.name,
      orderId: purchase.orderId,
      displayLabel: purchase.displayLabel,
      date: purchase.date,
      notes: purchase.notes,
    })
    .from(purchase)
    .innerJoin(
      vendor,
      and(eq(purchase.vendorId, vendor.id), notDeleted(vendor)),
    )
    .where(
      and(
        notDeleted(purchase),
        options.ids?.length
          ? inArray(
              purchase.id,
              options.ids.map((id) => parseEntityId("purchase", id)),
            )
          : undefined,
      ),
    );
  const rows =
    options.limit == null ? await query : await query.limit(options.limit);
  return rows.map((row) => ({
    entityKind: "purchase",
    entityId: row.id,
    embeddingText: buildPurchaseEmbeddingText(row),
  }));
}
export const purchaseSearch = {
  productGrouping: {
    role: "activity",
    productId: (candidateId) => sql`(
            SELECT CASE
              WHEN count(pp.id) = 1 AND count(p.id) = 1
                THEN (array_agg(pp."toEntityId"))[1]
            END
            FROM "Purchase" purchase
            LEFT JOIN "EntityLink" pp
              ON pp."fromEntityId" = purchase.id AND ${liveAliasSql("pp")} AND pp."kind" = 'purchaseProduct'
            LEFT JOIN "Product" p
              ON p.id = pp."toEntityId" AND ${liveAliasSql("p")}
            WHERE purchase.id = ${candidateId} AND ${liveAliasSql("purchase")}
    )`,
  },
  document: ({ types, requested, bounded }) => sql`
      SELECT ${entitySchema.enum.purchase}, pu."id"::text, pu."shortcode",
        COALESCE(
          NULLIF(pu."displayLabel", ''),
          CASE WHEN NULLIF(pu."orderId", '') IS NOT NULL THEN v."name" || ' · #' || pu."orderId"
               ELSE concat_ws(' · ', v."name", pu."date"::text) END
        ),
        CASE WHEN NULLIF(pu."displayLabel", '') IS NOT NULL
             THEN concat_ws(' · ', v."name", CASE WHEN NULLIF(pu."orderId", '') IS NOT NULL THEN '#' || pu."orderId" END)
             ELSE NULLIF(pu."date"::text, '') END,
        NULL, ARRAY[]::text[], ARRAY[pu."orderId", pu."displayLabel", pu."notes", v."name", v."website", pu."date"::text]::text[]
      FROM "Purchase" pu JOIN "Vendor" v ON v."id" = pu."vendorId" AND ${notDeleted(alias(searchTablevendor, "v"))}
      WHERE ${notDeleted(alias(searchTablepurchase, "pu"))} AND ${entitySchema.enum.purchase} IN (${types}) AND ${requested?.match({ entity: "purchase", id: sql`pu."id"` }) ?? sql`TRUE`} AND ${bounded(sql`pu."createdAt"`)}`,
  embedding: loadEmbeddingText,
  // Matches the inner join to a live Vendor in both `document` and `embedding`.
  liveIds: async (db, ids) => {
    if (ids.length === 0) return [];
    const rows = await unwrapDb(db)
      .select({ id: purchase.id })
      .from(purchase)
      .innerJoin(
        vendor,
        and(eq(purchase.vendorId, vendor.id), notDeleted(vendor)),
      )
      .where(
        and(
          notDeleted(purchase),
          sql`${purchase.id} = ANY(${uuidArrayParam(ids.map((id) => parseEntityId("purchase", id)))})`,
        ),
      );
    return rows.map((row) => row.id);
  },
} satisfies SearchReadPort;
