import { type SearchHit, searchEntityScope } from "@cubby/schemas/search";
import { sql } from "drizzle-orm";
import { z } from "zod";

import type { Database } from "~/server/db";
import {
  executeSearchDocumentSql,
  storedDisplaySql,
} from "~/server/generic/search/repo/search-document-read";
import {
  cleanSnippet,
  describeLexicalMatch,
  lexicalCandidatesSql,
  matchFieldSql,
  matchSnippetSql,
  parseLexicalQuery,
  searchTermsSql,
} from "~/server/generic/search/repo/search-lexical";
import { TraceNames, withTrace } from "~/server/observability/tracing";

import {
  type InternalSearchCandidate,
  publicSearchHit,
  searchCandidateRowSchema,
  type ServiceSearchQueryInput,
  toSearchCandidate,
} from "./search-candidate";

const lexicalCandidateRowSchema = searchCandidateRowSchema
  .omit({ matchKind: true, matchReason: true })
  .extend({ tier: z.number() });

const lexicalCountRowSchema = z.object({ total: z.coerce.number().int() });

/** Count every indexed lexical match for pagination without an arbitrary cap. */
export async function countLexicalSearchCandidates(
  db: Database,
  input: Pick<ServiceSearchQueryInput, "query" | "entityKinds">,
): Promise<number> {
  const query = parseLexicalQuery(input.query);
  const entityKinds = searchEntityScope(input);
  if (!query || entityKinds.length === 0) return 0;
  const rows = await executeSearchDocumentSql(
    db,
    lexicalCountRowSchema,
    sql`
      WITH ${lexicalCandidatesSql(query, entityKinds, undefined)}
      SELECT count(*)::int AS total
      FROM scored
      JOIN "Entity" e ON e."id" = scored."entityId"
    `,
  );
  return rows[0]?.total ?? 0;
}

/** One indexed lexical candidate query; rank before applying the caller limit. */
export async function findLexicalSearchCandidates(
  db: Database,
  input: ServiceSearchQueryInput,
  maxLimit = 200,
): Promise<InternalSearchCandidate[]> {
  const query = parseLexicalQuery(input.query);
  const entityKinds = searchEntityScope(input);
  if (!query || entityKinds.length === 0) return [];
  const limit = Math.min(Math.max(input.limit ?? 5, 1), maxLimit);
  return withTrace(
    TraceNames.service("search", "lexicalCandidates"),
    async (span) => {
      const candidates = await executeSearchDocumentSql(
        db,
        lexicalCandidateRowSchema,
        sql`
    WITH ${lexicalCandidatesSql(query, entityKinds, input.offset === undefined ? limit : undefined)},
    ranked AS (
      SELECT scored.*, e."shortcode"
      FROM scored
      JOIN "Entity" e ON e."id" = scored."entityId"
      ORDER BY tier, text_rank DESC, sim_rank DESC, scored."updatedAt" DESC, e."shortcode" ASC
      LIMIT ${limit} OFFSET ${input.offset ?? 0}
    ),
    classified AS (
      SELECT sd."entityId"::text AS "entityId", r."shortcode" AS id, sd."entityKind",
        sd.title, sd.subtitle, sd."typeHint",
        ${storedDisplaySql("sd")},
        sd.body, sd."imageText", ${matchFieldSql(query)} AS "matchField",
        r.tier, r.text_rank, r.sim_rank, r."updatedAt"
      FROM ranked r
      JOIN "SearchDocument" sd ON sd.id = r.id
      JOIN q ON q.kind = sd."entityKind"
    )
    SELECT c."entityId", c.id, c."entityKind", c.title, c.subtitle, c."typeHint",
      c.emoji, c."coverImageKey", c.facts, c."fieldFacts",
      c."groupProductId",
      c."matchField", c.tier,
      jsonb_build_object('tier', c.tier, 'textRank', c.text_rank, 'trigramSimilarity', c.sim_rank) AS scores,
      ${searchTermsSql(input.query)} AS "matchTerms",
      ${matchSnippetSql(query)} AS "matchSnippet"
    FROM classified c
    ORDER BY c.tier, c.text_rank DESC, c.sim_rank DESC, c."updatedAt" DESC, c.id ASC
  `,
      );
      span.setAttributes({
        "search.query_length": query.normalized.length,
        "search.scope_count": entityKinds.length,
        "search.limit": limit,
        "search.candidate_count": candidates.length,
      });
      return candidates.map(({ tier, ...row }) => ({
        ...toSearchCandidate({
          ...row,
          ...describeLexicalMatch(tier, row.matchField),
        }),
        matchSnippet: cleanSnippet(row.matchSnippet),
      }));
    },
  );
}

export async function findSearchHits(
  db: Database,
  input: ServiceSearchQueryInput,
): Promise<SearchHit[]> {
  return (await findLexicalSearchCandidates(db, input, 50)).map(
    publicSearchHit,
  );
}
