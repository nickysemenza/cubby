import type { SearchDiagnostics } from "@cubby/schemas/search";
import { searchEntityScope } from "@cubby/schemas/search";
import type {
  RelatedSearchGroupsInput,
  RelatedSearchOut,
} from "@cubby/schemas/search-related";
import { getErrorMessage } from "@cubby/schemas/values/error-utils";

import type { Database } from "~/server/db";
import {
  type EntityEmbeddingCandidate,
  findSemanticEntityCandidates,
} from "~/server/generic/embedding/repo/entity-embedding-search";
import {
  SEMANTIC_MIN_QUERY_LENGTH,
  SEMANTIC_RELATED_MIN_SIMILARITY,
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
  searchGroupProductsSql,
  searchIdRowsSql,
} from "~/server/generic/search/repo/search-document-read";
import { searchTerms } from "~/server/generic/search/repo/search-lexical";
import { createLogger } from "~/server/observability/log";

import { abortError, raceWithSignal } from "./optional-search-deadline";
import {
  type InternalSearchCandidate,
  publicSearchHit,
  readSearchHitRefs,
  type ServiceSearchQueryInput,
} from "./search-candidate";
import { SearchTimings } from "./search-diagnostics";
import {
  buildSearchGroups,
  searchGroupProductRowSchema,
  selectSearchGroups,
} from "./search-grouping.service";

const log = createLogger("search");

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

/** Ranked semantic candidates without presentation hydration. */
export async function findRelatedSearchCandidates(
  db: Database | undefined,
  input: ServiceSearchQueryInput & { rerank?: boolean },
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
    const skipRerank = input.rerank === false;
    const fetchLimit = Math.min(Math.max(limit * 2, 16), 24);
    const scan = await raceWithSignal(
      timings.measure("vectorize", () =>
        findSemanticEntityCandidates(db, port.vectorStore, embedding.vector, {
          entityKinds,
          limit: fetchLimit,
          ...(skipRerank
            ? { minSimilarity: SEMANTIC_RELATED_MIN_SIMILARITY }
            : {}),
        }),
      ),
      signal,
    );
    candidateCount = scan.candidates.length;
    let orderedCandidates: (EntityEmbeddingCandidate & {
      rerankScore?: number;
    })[] = skipRerank
      ? [...scan.candidates].sort(
          (left, right) => right.similarity - left.similarity,
        )
      : scan.candidates;
    const rerank = skipRerank ? undefined : port.rerank;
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
  return { ...related, results: related.results.map(publicSearchHit) };
}

const readSearchGroupProducts = async (db: Database, ids: string[]) =>
  ids.length
    ? executeSearchDocumentSql(
        db,
        searchGroupProductRowSchema,
        searchGroupProductsSql(searchIdRowsSql(ids)),
      )
    : [];

export async function findRelatedSearchGroups(
  db: Database,
  input: RelatedSearchGroupsInput,
  signal?: AbortSignal,
) {
  const timings = new SearchTimings();
  const related = await findRelatedSearchCandidates(
    db,
    { ...input, limit: Math.min(Math.max(input.limit * 4, 32), 50) },
    undefined,
    50,
    timings,
    signal,
  );
  const { results, ...coverage } = related;
  if (related.status === "unavailable") return { ...coverage, groups: [] };
  signal?.throwIfAborted();
  const selected = selectSearchGroups(results, input);
  const products = await raceWithSignal(
    timings.measure("hydrate", () =>
      readSearchGroupProducts(db, [
        ...new Set(results.flatMap((hit) => hit.groupProductId ?? [])),
      ]),
    ),
    signal,
  );
  const groups = buildSearchGroups(selected, products);
  return {
    ...coverage,
    groups,
    diagnostics: timings.diagnostics({
      ...coverage.diagnostics,
      returnedCount: groups.length,
    }),
  };
}
