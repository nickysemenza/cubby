import { entityRefKey } from "@cubby/schemas/entity";
import {
  type RelatedSearchOut,
  type SearchDiagnostics,
  type SearchableEntity,
  type SearchHit,
  type SearchQueryInput,
  searchHitSchema,
  searchPlacementSummarySchema,
  searchEntityScope,
} from "@cubby/schemas/search";
import { getErrorMessage } from "@cubby/schemas/values/error-utils";
import { sql } from "drizzle-orm";
import { z } from "zod";

import { mapConcurrently } from "~/lib/concurrency-limiter";
import type { Database } from "~/server/db";
import { resolveEntityDisplayImages } from "~/server/entity-kernel/repo/entity-display-image";
import { loadRecordEmojiReferences } from "~/server/entity-kernel/repo/entity-emoji";
import { kernelScaffold } from "~/server/entity-kernel/scaffolds";
import {
  type EntityEmbeddingCandidate,
  findSemanticEntityCandidates,
} from "~/server/generic/embedding/repo/entity-embedding-search";
import {
  SEMANTIC_MIN_QUERY_LENGTH,
  SEMANTIC_SEARCH_RERANK_MIN_SCORE,
} from "~/server/generic/embedding/service/semantic/constants";
import {
  embedQueryWithMeta,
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
  resolveSearchCoverUrl,
} from "~/server/generic/search/repo/search-document";
import {
  cleanSnippet,
  describeLexicalMatch,
  lexicalCandidatesSql,
  matchFieldSql,
  matchSnippetSql,
  parseLexicalQuery,
  searchMatchFieldSql,
  searchMatchKindSql,
  searchTerms,
  searchTermsSql,
} from "~/server/generic/search/repo/search-lexical";
import type {
  SearchFactLoader,
  SearchHitRef,
} from "~/server/generic/search/repo/search-read-port";
import { liveAliasSql } from "~/server/lib/live-row";
import { createLogger } from "~/server/observability/log";
import { TraceNames, withTrace } from "~/server/observability/tracing";

import { SearchTimings } from "./search-diagnostics";

const log = createLogger("search");

const projectedCandidateRowSchema = searchHitSchema
  .omit({ imageUrl: true, fieldFacts: true })
  .extend({
    entityId: z.uuid(),
    groupProductId: z.uuid().nullable().optional(),
    groupRole: z.enum(["anchor", "activity"]).nullable().optional(),
    coverImageKey: z.string().nullable().optional(),
    fieldFacts: z.record(z.string(), z.json()).nullable().optional(),
    placementSummary: searchPlacementSummarySchema.nullable().optional(),
  });

export type InternalSearchCandidate = Omit<
  z.output<typeof projectedCandidateRowSchema>,
  "coverImageKey" | "fieldFacts"
> & {
  imageUrl?: string | null;
  /** `undefined` when not yet projected on SearchDocument; object when projected. */
  fieldFacts?: Record<string, z.infer<ReturnType<typeof z.json>>>;
  /** True when the SearchDocument row already carries its display projection. */
  projected?: boolean;
};
export type InternalSearchHit = SearchHit & {
  entityId: string;
  projected?: boolean;
};
type ServiceSearchQueryInput = Omit<SearchQueryInput, "limit"> & {
  limit?: number;
  /** Set, even to 0, by callers that page: every page then has one order. */
  offset?: number;
};

const toInternalCandidate = (
  row: z.output<typeof projectedCandidateRowSchema>,
): InternalSearchCandidate => {
  const { coverImageKey, fieldFacts, ...rest } = row;
  const projected = fieldFacts !== null && fieldFacts !== undefined;
  return {
    ...rest,
    imageUrl: resolveSearchCoverUrl(coverImageKey),
    ...(projected ? { fieldFacts } : {}),
    projected,
  };
};

export interface RelatedSearchPort {
  readonly configured: () => boolean;
  readonly embedWithMeta: typeof embedQueryWithMeta;
  readonly vectorStore: VectorStorePort;
  readonly rerank?: typeof rerankContexts;
}

export type InternalRelatedSearchCandidates = {
  diagnostics: SearchDiagnostics;
} & (
  | {
      status: "ready";
      results: InternalSearchCandidate[];
    }
  | {
      status: "unavailable";
      results: [];
      reason?: "quota" | "rate_limited" | "upstream_error";
      detail?: string;
    }
);

const productionRelatedSearchPort: RelatedSearchPort = {
  configured: semanticEmbeddingsConfigured,
  embedWithMeta: embedQueryWithMeta,
  vectorStore: productionVectorStore,
  rerank: rerankContexts,
};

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

export const hydrateHits = async (
  db: Database,
  candidates: InternalSearchCandidate[],
): Promise<InternalSearchHit[]> => {
  const unprojected = candidates.filter((candidate) => !candidate.projected);
  if (unprojected.length === 0) {
    return candidates.map((candidate) => ({
      ...candidate,
      emoji: candidate.emoji ?? null,
      imageUrl: candidate.imageUrl ?? null,
      facts: [...candidate.facts],
    }));
  }
  const [emojis, images, facts] = await Promise.all([
    loadRecordEmojiReferences(db, unprojected),
    hydrateThumbnails(db, unprojected),
    loadSearchFacts(db, unprojected),
  ]);
  return candidates.map((candidate) => {
    const {
      groupProductId: _groupProductId,
      groupRole: _groupRole,
      placementSummary: _placementSummary,
      ...base
    } = candidate;
    if (base.projected) {
      return {
        ...base,
        emoji: base.emoji ?? null,
        imageUrl: base.imageUrl ?? null,
        facts: [...base.facts],
      };
    }
    const key = entityRefKey(base.entityKind, base.entityId);
    return {
      ...base,
      facts: [...(facts.get(base.entityId) ?? [])],
      emoji: emojis.get(key) ?? null,
      imageUrl: images.get(key) ?? null,
    };
  });
};

const publicHits = (hits: InternalSearchHit[]): SearchHit[] =>
  hits.map(({ entityId: _entityId, projected: _projected, ...hit }) => hit);

const lexicalCandidateRowSchema = projectedCandidateRowSchema
  .omit({ matchKind: true, matchReason: true })
  .extend({ tier: z.number() });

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
        sd.emoji, sd."coverImageKey", sd.facts, sd."fieldFacts",
        sd."groupProductId"::text AS "groupProductId", sd."groupRole", sd."placementSummary",
        sd.body, sd."imageText", ${matchFieldSql(query)} AS "matchField",
        r.tier, r.text_rank, r.sim_rank, r."updatedAt"
      FROM ranked r
      JOIN "SearchDocument" sd ON sd.id = r.id
      JOIN q ON q.kind = sd."entityKind"
    )
    SELECT c."entityId", c.id, c."entityKind", c.title, c.subtitle, c."typeHint",
      c.emoji, c."coverImageKey", c.facts, c."fieldFacts",
      c."groupProductId", c."groupRole", c."placementSummary",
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
        ...toInternalCandidate({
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
  return publicHits(
    await hydrateHits(db, await findLexicalSearchCandidates(db, input, 50)),
  );
}

function abortError(signal: AbortSignal): Error {
  return signal.reason instanceof Error
    ? signal.reason
    : new Error("Related search timed out");
}

export function raceWithSignal<T>(
  work: Promise<T>,
  signal: AbortSignal | undefined,
): Promise<T> {
  if (!signal) return work;
  if (signal.aborted) {
    // SILENT: prevent unhandled rejection if aborted background work later fails.
    work.catch(() => undefined);
    return Promise.reject(abortError(signal));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      // SILENT: prevent unhandled rejection if aborted background work later fails.
      work.catch(() => undefined);
      reject(abortError(signal));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    void work.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener("abort", onAbort);
        // oxlint-disable-next-line typescript/prefer-promise-reject-errors -- propagates the original rejection unchanged
        reject(error);
      },
    );
  });
}

/** Ranked semantic candidates without presentation hydration. */
export async function findRelatedSearchCandidates(
  db: Database | undefined,
  input: ServiceSearchQueryInput,
  port: RelatedSearchPort = productionRelatedSearchPort,
  maxLimit = 50,
  timings = new SearchTimings(),
  signal?: AbortSignal,
): Promise<InternalRelatedSearchCandidates> {
  const matchTerms = searchTerms(input.query);
  let cacheStatus: SearchDiagnostics["cacheStatus"] = "none";
  let candidateCount = 0;
  const diagnostics = (returnedCount: number) =>
    timings.diagnostics({
      readPolicy: "strong",
      parsedTerms: matchTerms,
      cacheStatus,
      candidateCount,
      returnedCount,
    });
  if (
    input.query.trim().length < SEMANTIC_MIN_QUERY_LENGTH ||
    !port.configured()
  )
    return { status: "unavailable", results: [], diagnostics: diagnostics(0) };
  if (!db) throw new Error("Configured related search requires a database.");
  try {
    if (signal?.aborted) throw abortError(signal);
    const embedding = await raceWithSignal(
      timings.measure("embed", () =>
        port.embedWithMeta(input.query, { db, interactive: true }),
      ),
      signal,
    );
    if (!embedding)
      return {
        status: "unavailable",
        results: [],
        diagnostics: diagnostics(0),
      };
    if (signal?.aborted) throw abortError(signal);
    const limit = Math.min(Math.max(input.limit ?? 5, 1), maxLimit);
    const entityKinds = searchEntityScope(input);
    cacheStatus = embedding.cacheStatus;
    const fetchLimit = Math.min(Math.max(limit * 2, 16), 24);
    const scan = await raceWithSignal(
      timings.measure("vectorize", () =>
        findSemanticEntityCandidates(db, port.vectorStore, embedding.vector, {
          entityKinds,
          limit: fetchLimit,
        }),
      ),
      signal,
    );
    candidateCount = scan.candidates.length;
    let orderedCandidates: (EntityEmbeddingCandidate & {
      rerankScore?: number;
    })[] = scan.candidates;
    const rerank = port.rerank;
    if (orderedCandidates.length > 0 && rerank) {
      if (signal?.aborted) throw abortError(signal);
      const reranked = await raceWithSignal(
        timings.measure("rerank", () =>
          rerank(
            input.query,
            orderedCandidates.map((candidate) =>
              [
                candidate.title,
                candidate.subtitle,
                candidate.body,
                candidate.imageText,
              ]
                .filter(Boolean)
                .join("\n"),
            ),
            { db, topK: limit, operation: "globalSearch", interactive: true },
          ),
        ),
        signal,
      );
      if (reranked) {
        orderedCandidates = reranked
          .filter((hit) => hit.score >= SEMANTIC_SEARCH_RERANK_MIN_SCORE)
          .flatMap((hit) => {
            const candidate = scan.candidates[hit.index];
            return candidate ? [{ ...candidate, rerankScore: hit.score }] : [];
          });
      }
    }
    if (signal?.aborted) throw abortError(signal);
    const refs = orderedCandidates.slice(0, limit);
    const candidates = await raceWithSignal(
      timings.measure("hydrate", () => readSearchHitRefs(db, refs)),
      signal,
    );
    const candidateByRef = new Map(
      candidates.map(
        (candidate) =>
          [`${candidate.entityKind}:${candidate.entityId}`, candidate] as const,
      ),
    );
    const results: InternalSearchCandidate[] = refs.flatMap((ref) => {
      const candidate = candidateByRef.get(`${ref.entityKind}:${ref.entityId}`);
      if (!candidate) return [];
      return [
        {
          ...candidate,
          matchKind: "semantic",
          matchField: "embedding",
          scores: {
            vectorSimilarity: ref.similarity,
            rerankScore: ref.rerankScore,
          },
          matchReason: "Related meaning match",
          matchTerms,
        },
      ];
    });
    return {
      status: "ready",
      diagnostics: diagnostics(results.length),
      results,
    };
  } catch (error) {
    if (signal?.aborted) throw abortError(signal);
    log.warn("related failed", { message: getErrorMessage(error) });
    return {
      ...optionalAiUnavailable(error),
      diagnostics: diagnostics(0),
      results: [],
    };
  }
}

/** Semantic results remain a separate section and never block lexical hits. */
export async function findRelatedSearchHits(
  db: Database | undefined,
  input: ServiceSearchQueryInput,
  port: RelatedSearchPort = productionRelatedSearchPort,
  signal?: AbortSignal,
): Promise<RelatedSearchOut> {
  const timings = new SearchTimings();
  const related = await findRelatedSearchCandidates(
    db,
    input,
    port,
    12,
    timings,
    signal,
  );
  if (related.status === "unavailable") return related;
  if (!db) throw new Error("Configured related search requires a database.");
  try {
    if (signal?.aborted) throw abortError(signal);
    const results = publicHits(
      await raceWithSignal(
        timings.measure("hydrate", () => hydrateHits(db, related.results)),
        signal,
      ),
    );
    return {
      status: "ready",
      results,
      diagnostics: timings.diagnostics({
        ...related.diagnostics,
        returnedCount: results.length,
      }),
    };
  } catch (error) {
    if (signal?.aborted) throw abortError(signal);
    log.warn("related failed", { message: getErrorMessage(error) });
    return {
      ...optionalAiUnavailable(error),
      diagnostics: timings.diagnostics({
        ...related.diagnostics,
        returnedCount: 0,
      }),
      results: [],
    };
  }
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
  const rows = await executeSearchDocumentSql(
    db,
    projectedCandidateRowSchema,
    sql`
      WITH refs("entityKind", "entityId", ordinal) AS (VALUES ${values})
      SELECT sd."entityId"::text AS "entityId", e."shortcode" AS id,
        sd."entityKind", sd.title, sd.subtitle, sd."typeHint",
        sd.emoji, sd."coverImageKey", sd.facts, sd."fieldFacts",
        sd."groupProductId"::text AS "groupProductId", sd."groupRole", sd."placementSummary",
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
  return rows.map(toInternalCandidate);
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
