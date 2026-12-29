import { parseEntityId } from "@cubby/schemas/identifiers";
import { sql, and, inArray } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";

import {
  sourceObservationColumns,
  sourceObservationFacts,
  sourceObservationFactsFrom,
} from "~/domains/transaction-import/server/repo/source-observation-state";
import { normalizeSearchText } from "~/lib/search-normalization";
import type { Database, DrizzleTransaction } from "~/server/db";
import { unwrapDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { uuidArrayParam } from "~/server/db/helpers/query";
import { sourceTransactionRecord as searchTablesourceTransactionRecord } from "~/server/db/schema";
import { sourceTransactionRecord } from "~/server/db/schema";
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
      id: sourceObservationColumns.id,
      source: sourceObservationColumns.source,
      rawDescription: sourceObservationColumns.rawDescription,
      merchant: sourceObservationColumns.merchant,
      accountDescriptor: sourceObservationColumns.accountDescriptor,
      sourceCategory: sourceObservationColumns.sourceCategory,
      notes: sourceObservationColumns.notes,
    })
    .from(sourceObservationFactsFrom)
    .where(
      and(
        notDeleted(sourceTransactionRecord),
        options.ids?.length
          ? inArray(
              sourceTransactionRecord.id,
              options.ids.map((id) =>
                parseEntityId("sourceTransactionRecord", id),
              ),
            )
          : undefined,
      ),
    );
  const rows =
    options.limit === undefined
      ? await query
      : await query.limit(options.limit);
  return rows.map((row) => ({
    entityKind: "sourceTransactionRecord",
    entityId: row.id,
    embeddingText: normalizeSearchText(
      [
        row.source,
        row.rawDescription,
        row.merchant,
        row.accountDescriptor,
        row.sourceCategory,
        row.notes,
      ]
        .filter(Boolean)
        .join(" "),
    ),
  }));
}
export const sourceTransactionRecordSearch = {
  document: ({ types, requested, bounded }) => sql`
      SELECT 'sourceTransactionRecord', r.id::text, r.shortcode,
        COALESCE(NULLIF(r."rawDescription", ''), r.merchant, r."accountDescriptor"), r."accountDescriptor",
        r.source, ARRAY[r."externalId"]::text[], ${storedKeywords("sourceTransactionRecord", "r")} || ARRAY[r.notes]::text[]
      FROM ${sourceObservationFacts} r WHERE ${notDeleted(alias(searchTablesourceTransactionRecord, "r"))} AND 'sourceTransactionRecord' IN (${types}) AND ${requested?.match({ entity: "sourceTransactionRecord", id: sql`r.id` }) ?? sql`TRUE`} AND ${bounded(sql`r."createdAt"`)}`,
  embedding: loadEmbeddingText,
  // Observation facts add only joins that cannot drop a record (`eventId` is a
  // required reference), so soft deletion alone decides existence.
  liveIds: async (db, ids) => {
    if (ids.length === 0) return [];
    const rows = await unwrapDb(db)
      .select({ id: sourceTransactionRecord.id })
      .from(sourceTransactionRecord)
      .where(
        and(
          notDeleted(sourceTransactionRecord),
          sql`${sourceTransactionRecord.id} = ANY(${uuidArrayParam(ids.map((id) => parseEntityId("sourceTransactionRecord", id)))})`,
        ),
      );
    return rows.map((row) => row.id);
  },
} satisfies SearchReadPort;
