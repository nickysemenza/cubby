import { entityRefKey } from "@cubby/schemas/entity";
import {
  type RelatedSearchOut,
  type SearchableEntity,
  type SearchHit,
  type SearchQueryInput,
  searchHitSchema,
  searchableEntities,
} from "@cubby/schemas/search";
import { getErrorMessage } from "@cubby/shared";
import { createLogger } from "@cubby/worker-tracing";
import { type SQL, sql } from "drizzle-orm";
import { z } from "zod";

import { mapConcurrently } from "~/lib/concurrency-limiter";
import { normalizeSearchText } from "~/lib/search-normalization";
import type { Database } from "~/server/db";
import { resolveEntityDisplayImages } from "~/server/entity-kernel/repo/entity-display-image";
import { loadRecordEmojiReferences } from "~/server/entity-kernel/repo/entity-emoji";
import { findSemanticEntityCandidates } from "~/server/generic/embedding/repo/entity-embedding-search";
import {
  SEMANTIC_MIN_QUERY_LENGTH,
  SEMANTIC_SEARCH_RERANK_MIN_SCORE,
} from "~/server/generic/embedding/service/semantic/constants";
import {
  embedQuery,
  optionalAiUnavailable,
  semanticEmbeddingsConfigured,
} from "~/server/generic/embedding/service/semantic/embeddings";
import { rerankContexts } from "~/server/generic/embedding/service/semantic/reranker";
import {
  productionVectorStore,
  type VectorStorePort,
} from "~/server/generic/embedding/service/semantic/vector-store";
import {
  executeSearchDocumentSql,
  searchDocumentKindsSql,
  searchMatchFieldSql,
  searchMatchKindSql,
} from "~/server/generic/search/repo/search-document";
import {
  buildPrefixTsQuery,
  exactCodeMatch,
  indexedSearchArrayMatch,
  searchTerms,
  typoMatch,
} from "~/server/generic/search/repo/search-lexical";
import type {
  SearchFactLoader,
  SearchHitRef,
} from "~/server/generic/search/repo/search-read-port";
import { liveAliasSql } from "~/server/lib/live-row";
import { textArrayMatchSql } from "~/server/lib/name-alias-match";
import { TraceNames, withTrace } from "~/server/observability/tracing";

const log = createLogger("search");

const candidateSchema = searchHitSchema.omit({ imageUrl: true }).extend({
  entityId: z.uuid(),
});
export type InternalSearchCandidate = z.output<typeof candidateSchema>;
export type InternalSearchHit = SearchHit & { entityId: string };
type ServiceSearchQueryInput = Omit<SearchQueryInput, "limit"> & {
  limit?: number;
  offset?: number;
};

export interface RelatedSearchPort {
  readonly configured: () => boolean;
  readonly embed: typeof embedQuery;
  readonly vectorStore: VectorStorePort;
  readonly rerank?: typeof rerankContexts;
}

export type InternalRelatedSearchCandidates =
  | {
      status: "ready";
      results: InternalSearchCandidate[];
    }
  | {
      status: "unavailable";
      results: [];
      reason?: "quota" | "rate_limited" | "upstream_error";
      detail?: string;
    };

const productionRelatedSearchPort: RelatedSearchPort = {
  configured: semanticEmbeddingsConfigured,
  embed: embedQuery,
  vectorStore: productionVectorStore,
  rerank: rerankContexts,
};

const scopes = (entityKinds?: SearchableEntity[]) =>
  entityKinds?.length ? entityKinds : [...searchableEntities];

const textArray = (values: string[]): SQL =>
  values.length === 0
    ? sql`ARRAY[]::text[]`
    : sql`ARRAY[${sql.join(
        values.map((value) => sql`${value}`),
        sql`, `,
      )}]::text[]`;

async function hydrateThumbnails(
  db: Database,
  refs: ReadonlyArray<{ entityKind: SearchableEntity; entityId: string }>,
): Promise<Map<string, string | null>> {
  const images = await resolveEntityDisplayImages(db, refs);
  return new Map(
    refs.map((ref) => [
      entityRefKey(ref.entityKind, ref.entityId),
      images.get(entityRefKey(ref.entityKind, ref.entityId))?.url ?? null,
    ]),
  );
}

const loadSearchFacts = async (
  db: Database,
  candidates: InternalSearchCandidate[],
) => {
  const { kernelScaffold } = await import("~/server/entity-kernel/scaffolds");
  const batches = new Map<SearchFactLoader, SearchHitRef[]>();
  for (const candidate of candidates) {
    const load = kernelScaffold(candidate.entityKind)?.search?.facts;
    if (!load) continue;
    const batch = batches.get(load) ?? [];
    batch.push(candidate);
    batches.set(load, batch);
  }
  const results = await mapConcurrently(
    Array.from(batches),
    2,
    ([load, refs]) => load(db, refs),
  );
  return new Map(results.flatMap((result) => [...result]));
};

const hydrateHits = async (
  db: Database,
  candidates: InternalSearchCandidate[],
): Promise<InternalSearchHit[]> => {
  const [emojis, images] = await Promise.all([
    loadRecordEmojiReferences(db, candidates),
    hydrateThumbnails(db, candidates),
  ]);
  const facts = await loadSearchFacts(db, candidates);
  return candidates.map((candidate) => {
    const key = entityRefKey(candidate.entityKind, candidate.entityId);
    return {
      ...candidate,
      facts: [...(facts.get(candidate.entityId) ?? [])],
      emoji: emojis.get(key) ?? null,
      imageUrl: images.get(key) ?? null,
    };
  });
};

const publicHits = (hits: InternalSearchHit[]): SearchHit[] =>
  hits.map(({ entityId: _entityId, ...hit }) => hit);

/** One indexed lexical candidate query; rank before applying the caller limit. */
export async function findLexicalSearchCandidates(
  db: Database,
  input: ServiceSearchQueryInput,
  maxLimit = 200,
): Promise<InternalSearchCandidate[]> {
  const normalized = normalizeSearchText(input.query);
  const tsQuery = buildPrefixTsQuery(input.query);
  if (!normalized || !tsQuery) return [];
  const limit = Math.min(Math.max(input.limit ?? 5, 1), maxLimit);
  const entityKinds = scopes(input.entityKinds);
  const matchTerms = textArray(searchTerms(input.query));
  // A mixed OR with array-element membership made PostgreSQL scan the corpus.
  // Its own UNION arm lets both the lexical and array indexes admit candidates.
  const rows = await withTrace(
    TraceNames.service("search", "lexicalCandidates"),
    async (span) => {
      const candidates = await executeSearchDocumentSql(
        db,
        candidateSchema,
        sql`
    WITH q AS (SELECT to_tsquery('simple', ${tsQuery}) AS query),
    fuzzy AS (
      SELECT sd.id
      FROM "SearchDocument" sd
      WHERE ${liveAliasSql("sd")}
        AND ${searchDocumentKindsSql("sd", entityKinds)}
        AND ${typoMatch(normalized)}
      ORDER BY sd."normalizedText" <-> ${normalized}
      ${
        // Paged discovery must rank the complete fuzzy population on every
        // page; a per-page candidate limit would hide later matches.
        input.offset === undefined
          ? sql`LIMIT ${Math.min(limit * 4, 200)}`
          : sql``
      }
    ),
    candidates AS (
      SELECT sd.id
      FROM "SearchDocument" sd CROSS JOIN q
      WHERE ${liveAliasSql("sd")}
        AND ${searchDocumentKindsSql("sd", entityKinds)}
        AND (
          ${exactCodeMatch(normalized)}
          OR lower(sd.title) = ${normalized}
          OR lower(sd.title) LIKE ${`${normalized}%`}
          OR sd."searchVector" @@ q.query
        )
      UNION
      SELECT sd.id FROM "SearchDocument" sd
      WHERE ${liveAliasSql("sd")}
        AND ${searchDocumentKindsSql("sd", entityKinds)}
        AND ${indexedSearchArrayMatch(sql`sd.aliases || sd.keywords`, normalized)}
      UNION
      SELECT id FROM fuzzy
    )
    SELECT sd."entityId"::text AS "entityId", e."shortcode" AS id, sd."entityKind", sd.title, sd.subtitle, sd."typeHint",
      CASE
        WHEN ${exactCodeMatch(normalized)} OR lower(sd.title) = ${normalized}
          OR ${textArrayMatchSql({ values: sql`sd.aliases || sd.keywords`, query: normalized, match: "exact" })} THEN ${searchMatchKindSql("exact")}
        WHEN lower(sd.title) LIKE ${`${normalized}%`} OR ${textArrayMatchSql({ values: sql`sd.aliases || sd.keywords`, query: normalized, match: "prefix" })} THEN ${searchMatchKindSql("prefix")}
        WHEN sd."searchVector" @@ q.query THEN ${searchMatchKindSql("text")}
        ELSE ${searchMatchKindSql("fuzzy")}
      END AS "matchKind",
      CASE
        WHEN ${exactCodeMatch(normalized)} THEN ${searchMatchFieldSql("shortcode")}
        WHEN lower(sd.title) = ${normalized} OR lower(sd.title) LIKE ${`${normalized}%`} THEN ${searchMatchFieldSql("title")}
        WHEN ${textArrayMatchSql({ values: sql`sd.aliases`, query: normalized, match: "exact-or-prefix" })} THEN ${searchMatchFieldSql("alias")}
        WHEN ${textArrayMatchSql({ values: sql`sd.keywords`, query: normalized, match: "exact-or-prefix" })} THEN ${searchMatchFieldSql("keyword")}
        WHEN to_tsvector('simple', sd.title) @@ q.query THEN ${searchMatchFieldSql("title")}
        WHEN to_tsvector('simple', array_to_string(sd.aliases, ' ')) @@ q.query THEN ${searchMatchFieldSql("alias")}
        WHEN to_tsvector('simple', array_to_string(sd.keywords, ' ')) @@ q.query THEN ${searchMatchFieldSql("keyword")}
        WHEN sd."searchVector" @@ q.query THEN ${searchMatchFieldSql("body")}
        ELSE ${searchMatchFieldSql("title")}
      END AS "matchField",
      CASE
        WHEN ${exactCodeMatch(normalized)} THEN 'Exact shortcode match'
        WHEN lower(sd.title) = ${normalized} THEN 'Exact title match'
        WHEN ${textArrayMatchSql({ values: sql`sd.aliases`, query: normalized, match: "exact" })} THEN 'Exact alias match'
        WHEN ${textArrayMatchSql({ values: sql`sd.keywords`, query: normalized, match: "exact" })} THEN 'Exact identifier match'
        WHEN lower(sd.title) LIKE ${`${normalized}%`} THEN 'Title prefix match'
        WHEN ${textArrayMatchSql({ values: sql`sd.aliases`, query: normalized, match: "prefix" })} THEN 'Alias prefix match'
        WHEN ${textArrayMatchSql({ values: sql`sd.keywords`, query: normalized, match: "prefix" })} THEN 'Identifier prefix match'
        WHEN to_tsvector('simple', sd.title) @@ q.query THEN 'Title text match'
        WHEN to_tsvector('simple', array_to_string(sd.aliases, ' ')) @@ q.query THEN 'Alias text match'
        WHEN to_tsvector('simple', array_to_string(sd.keywords, ' ')) @@ q.query THEN 'Identifier text match'
        WHEN sd."searchVector" @@ q.query THEN 'Body text match'
        ELSE 'Title typo match'
      END AS "matchReason",
      ${matchTerms} AS "matchTerms"
    FROM candidates
    JOIN "SearchDocument" sd ON sd.id = candidates.id
    JOIN "Entity" e ON e."id" = sd."entityId"
    CROSS JOIN q
    ORDER BY
      CASE WHEN ${exactCodeMatch(normalized)} THEN 0
           WHEN lower(sd.title) = ${normalized} THEN 1
           WHEN ${textArrayMatchSql({ values: sql`sd.aliases || sd.keywords`, query: normalized, match: "exact" })} THEN 2
           WHEN lower(sd.title) LIKE ${`${normalized}%`} OR ${textArrayMatchSql({ values: sql`sd.aliases || sd.keywords`, query: normalized, match: "prefix" })} THEN 3
           WHEN sd."searchVector" @@ q.query THEN 4 ELSE 5 END,
      ts_rank_cd(sd."searchVector", q.query) DESC,
      similarity(sd."normalizedText", ${normalized}) DESC,
      sd."updatedAt" DESC, e."shortcode" ASC
    LIMIT ${limit} OFFSET ${input.offset ?? 0}
  `,
      );
      span.setAttributes({
        "search.query_length": normalized.length,
        "search.scope_count": entityKinds.length,
        "search.limit": limit,
        "search.candidate_count": candidates.length,
      });
      return candidates;
    },
  );
  return rows;
}

export async function findSearchHits(
  db: Database,
  input: ServiceSearchQueryInput,
): Promise<SearchHit[]> {
  return publicHits(
    await hydrateHits(db, await findLexicalSearchCandidates(db, input, 50)),
  );
}

/** Ranked semantic candidates without presentation hydration. */
export async function findRelatedSearchCandidates(
  db: Database | undefined,
  input: ServiceSearchQueryInput,
  port: RelatedSearchPort = productionRelatedSearchPort,
  maxLimit = 50,
): Promise<InternalRelatedSearchCandidates> {
  if (
    input.query.trim().length < SEMANTIC_MIN_QUERY_LENGTH ||
    !port.configured()
  )
    return { status: "unavailable", results: [] };
  if (!db) throw new Error("Configured related search requires a database.");
  try {
    const embedding = await port.embed(input.query, { db });
    if (!embedding) return { status: "unavailable", results: [] };
    const limit = Math.min(Math.max(input.limit ?? 5, 1), maxLimit);
    const entityKinds = scopes(input.entityKinds);
    const matchTerms = searchTerms(input.query);
    const fetchLimit = Math.min(Math.max(limit * 3, 24), 50);
    const scan = await findSemanticEntityCandidates(
      db,
      port.vectorStore,
      embedding,
      { entityKinds, limit: fetchLimit },
    );
    let orderedCandidates = scan.candidates;
    if (orderedCandidates.length > 0 && port.rerank) {
      const reranked = await port.rerank(
        input.query,
        orderedCandidates.map((candidate) =>
          [candidate.title, candidate.subtitle, candidate.semanticText]
            .filter(Boolean)
            .join("\n"),
        ),
        { db, topK: limit, operation: "globalSearch", interactive: true },
      );
      if (reranked) {
        orderedCandidates = reranked
          .filter((hit) => hit.score >= SEMANTIC_SEARCH_RERANK_MIN_SCORE)
          .flatMap((hit) => {
            const candidate = orderedCandidates[hit.index];
            return candidate ? [candidate] : [];
          });
      }
    }
    const refs = orderedCandidates.slice(0, limit);
    const hits = await hydrateSearchHitRefs(db, refs);
    const hitByRef = new Map(
      hits.map((hit) => [`${hit.entityKind}:${hit.entityId}`, hit] as const),
    );
    const results: InternalSearchCandidate[] = refs.flatMap((ref) => {
      const hit = hitByRef.get(`${ref.entityKind}:${ref.entityId}`);
      if (!hit) return [];
      const { imageUrl: _imageUrl, ...candidate } = hit;
      return [
        {
          ...candidate,
          matchKind: "semantic",
          matchField: "embedding",
          matchReason: "Related meaning match",
          matchTerms,
        },
      ];
    });
    return {
      status: "ready",
      results,
    };
  } catch (error) {
    log.warn("related failed", { message: getErrorMessage(error) });
    return {
      ...optionalAiUnavailable(error),
      results: [],
    };
  }
}

/** Semantic results remain a separate section and never block lexical hits. */
export async function findRelatedSearchHits(
  db: Database | undefined,
  input: ServiceSearchQueryInput,
  port: RelatedSearchPort = productionRelatedSearchPort,
): Promise<RelatedSearchOut> {
  const related = await findRelatedSearchCandidates(db, input, port, 12);
  if (related.status === "unavailable") return related;
  if (!db) throw new Error("Configured related search requires a database.");
  return {
    status: "ready",
    results: publicHits(await hydrateHits(db, related.results)),
  };
}

/**
 * Resolve already-ranked private refs to their live search documents, in ref
 * order, without display reads. A ref with no live document is absent. This is
 * intentionally internal to server services: callers must strip `entityId`
 * before crossing an API boundary.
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
  return executeSearchDocumentSql(
    db,
    candidateSchema,
    sql`
      WITH refs("entityKind", "entityId", ordinal) AS (VALUES ${values})
      SELECT sd."entityId"::text AS "entityId", e."shortcode" AS id,
        sd."entityKind", sd.title, sd.subtitle, sd."typeHint",
        ${searchMatchKindSql("semantic")} AS "matchKind", ${searchMatchFieldSql("embedding")} AS "matchField",
        'Related meaning match' AS "matchReason", ARRAY[]::text[] AS "matchTerms"
      FROM refs
      JOIN "SearchDocument" sd
        ON sd."entityKind" = refs."entityKind"
        AND sd."entityId" = refs."entityId"
        AND ${liveAliasSql("sd")}
      JOIN "Entity" e ON e."id" = sd."entityId"
      ORDER BY refs.ordinal
    `,
  );
}

/**
 * `readSearchHitRefs` plus the display fields global search shows. The same
 * `entityId` boundary rule applies.
 */
export async function hydrateSearchHitRefs(
  db: Database,
  refs: Parameters<typeof readSearchHitRefs>[1],
): Promise<InternalSearchHit[]> {
  return hydrateHits(db, await readSearchHitRefs(db, refs));
}
