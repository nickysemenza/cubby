import {
  type SearchableEntity,
  type SearchHit,
  type SearchQueryInput,
  searchHitSchema,
} from "@cubby/schemas/search";
import { sql } from "drizzle-orm";
import { z } from "zod";

import type { Database } from "~/server/db";
import {
  executeSearchDocumentSql,
  resolveSearchCoverUrl,
  storedDisplaySql,
} from "~/server/generic/search/repo/search-document-read";
import {
  searchMatchFieldSql,
  searchMatchKindSql,
} from "~/server/generic/search/repo/search-lexical";
import { liveAliasSql } from "~/server/lib/live-row";

export const searchCandidateRowSchema = searchHitSchema
  .omit({ imageUrl: true, fieldFacts: true })
  .extend({
    entityId: z.uuid(),
    groupProductId: z.uuid().nullable(),
    coverImageKey: z.string().nullable(),
    fieldFacts: z.record(z.string(), z.json()).nullable(),
  });

/** A hit with the private ids services join on; `publicSearchHit` drops them. */
export type InternalSearchCandidate = SearchHit & {
  entityId: string;
  /** The Product this record belongs under; a Product's own id. */
  groupProductId: string | null;
};

export type ServiceSearchQueryInput = Omit<SearchQueryInput, "limit"> & {
  limit?: number;
  /** Set, even to 0, by callers that page: every page then has one order. */
  offset?: number;
};

export const toSearchCandidate = ({
  coverImageKey,
  fieldFacts,
  ...row
}: z.output<typeof searchCandidateRowSchema>): InternalSearchCandidate => ({
  ...row,
  imageUrl: resolveSearchCoverUrl(coverImageKey),
  ...(fieldFacts ? { fieldFacts } : {}),
});

export const publicSearchHit = ({
  entityId: _entityId,
  groupProductId: _groupProductId,
  ...hit
}: InternalSearchCandidate): SearchHit => hit;

/**
 * Resolve already-ranked private refs to their live search documents, in ref
 * order. A ref with no live document is absent. Callers must strip `entityId`
 * (`publicSearchHit`) before crossing an API boundary.
 */
export async function readSearchHitRefs(
  db: Database,
  refs: ReadonlyArray<{
    entityKind: SearchableEntity;
    entityId: string;
  }>,
): Promise<InternalSearchCandidate[]> {
  if (refs.length === 0) return [];
  const values = sql.join(
    refs.map(
      (ref, index) =>
        sql`(${ref.entityKind}::text, ${ref.entityId}::uuid, ${index}::integer)`,
    ),
    sql`, `,
  );
  const rows = await executeSearchDocumentSql(
    db,
    searchCandidateRowSchema,
    sql`
      WITH refs("entityKind", "entityId", ordinal) AS (VALUES ${values})
      SELECT sd."entityId"::text AS "entityId", e."shortcode" AS id,
        sd."entityKind", sd.title, sd.subtitle, sd."typeHint",
        ${storedDisplaySql("sd")},
        ${searchMatchKindSql("semantic")} AS "matchKind", ${searchMatchFieldSql("embedding")} AS "matchField",
        'Related meaning match' AS "matchReason", ARRAY[]::text[] AS "matchTerms",
        NULL::text AS "matchSnippet"
      FROM refs
      JOIN "SearchDocument" sd
        ON sd."entityKind" = refs."entityKind"
        AND sd."entityId" = refs."entityId"
        AND ${liveAliasSql("sd")}
      JOIN "Entity" e ON e."id" = sd."entityId"
      ORDER BY refs.ordinal
    `,
  );
  return rows.map(toSearchCandidate);
}
