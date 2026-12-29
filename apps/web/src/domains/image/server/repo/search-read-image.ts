import { entitySchema } from "@cubby/schemas/entity";
import { parseEntityId } from "@cubby/schemas/identifiers";
import { sql, and, inArray } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";

import type { Database, DrizzleTransaction } from "~/server/db";
import { unwrapDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { uuidArrayParam } from "~/server/db/helpers/query";
import { image as searchTableimage } from "~/server/db/schema";
import { aiAnalysis, image } from "~/server/db/schema";
import { storedKeywords } from "~/server/generic/search/repo/search-read-port";
import type {
  EmbeddingLoadOptions,
  SearchableEntityText,
  SearchReadPort,
} from "~/server/generic/search/repo/search-read-port";

import { matchingDocumentText } from "./document-text";

async function loadEmbeddingText(
  db: Database | DrizzleTransaction,
  options: EmbeddingLoadOptions = {},
): Promise<SearchableEntityText[]> {
  const query = unwrapDb(db)
    .select({
      id: image.id,
      filename: image.filename,
      markdown: sql<string | null>`${aiAnalysis.result}->>'markdown'`,
    })
    .from(image)
    .leftJoin(aiAnalysis, matchingDocumentText)
    .where(
      and(
        notDeleted(image),
        options.ids?.length
          ? inArray(
              image.id,
              options.ids.map((id) => parseEntityId("image", id)),
            )
          : undefined,
      ),
    );
  const rows =
    options.limit === undefined
      ? await query
      : await query.limit(options.limit);
  return rows.map((row) => ({
    entityKind: "image",
    entityId: row.id,
    embeddingText: [row.filename, row.markdown].filter(Boolean).join("\n"),
  }));
}
export const imageSearch = {
  document: ({ types, requested, bounded }) => sql`
      SELECT ${entitySchema.enum.image}::text AS "entityKind", i."id"::text AS "entityId", i."shortcode",
        i.filename AS title, NULL::text AS subtitle, ${entitySchema.enum.image}::text AS "typeHint",
        ARRAY[]::text[] AS aliases, ${storedKeywords("image", "i")} AS keywords
      FROM "Image" i WHERE ${notDeleted(alias(searchTableimage, "i"))} AND ${entitySchema.enum.image} IN (${types}) AND ${requested?.match({ entity: "image", id: sql`i."id"` }) ?? sql`TRUE`} AND ${bounded(sql`i."createdAt"`)}`,
  embedding: loadEmbeddingText,
  // Embedding only left-joins optional PDF markdown, so soft deletion alone
  // decides existence without reading `AiAnalysis.result`.
  liveIds: async (db, ids) => {
    if (ids.length === 0) return [];
    const rows = await unwrapDb(db)
      .select({ id: image.id })
      .from(image)
      .where(
        and(
          notDeleted(image),
          sql`${image.id} = ANY(${uuidArrayParam(ids.map((id) => parseEntityId("image", id)))})`,
        ),
      );
    return rows.map((row) => row.id);
  },
} satisfies SearchReadPort;
