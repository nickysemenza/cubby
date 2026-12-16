import type { SearchableEntity, SearchHit } from "@cubby/schemas/search";
import { getErrorMessage } from "@cubby/schemas/values/error-utils";

import {
  markPreparationIncomplete,
  preparingWithoutProviders,
} from "~/server/ai/evaluation-inputs";
import { type AiCallOwner } from "~/server/ai/policy/call-owner";
import type { Database } from "~/server/db";
import {
  findSemanticEntityCandidates,
  type EntityEmbeddingCandidate,
} from "~/server/generic/embedding/repo/entity-embedding";
import { getSemanticEmbeddingConfig } from "~/server/generic/embedding/service/semantic/config";
import { SEMANTIC_MIN_QUERY_LENGTH } from "~/server/generic/embedding/service/semantic/constants";
import {
  embedQuery,
  optionalAiUnavailable,
  semanticEmbeddingsConfigured,
} from "~/server/generic/embedding/service/semantic/embeddings";
import { rerankContexts } from "~/server/generic/embedding/service/semantic/reranker";
import { productionVectorStore } from "~/server/generic/embedding/service/semantic/vector-store";
import {
  hydrateSearchHitRefs,
  readSearchHitRefs,
  type InternalSearchCandidate,
} from "~/server/generic/search/service/search.service";
import { createLogger } from "~/server/observability/log";
import { TraceNames, withTrace } from "~/server/observability/tracing";

const log = createLogger("semantic-search");

export interface SemanticProductCandidate {
  item: SearchHit & { entityId: string; name: string };
  similarity: number;
  reranked: boolean;
  reason: string;
}

type SemanticCandidate<Hit> = {
  item: Hit & { name: string };
  similarity: number;
  reranked: boolean;
  reason: string;
};

async function scanSemanticRefs(
  db: Database,
  query: string,
  limit: number,
  entityKind: SearchableEntity,
  options: { owner?: AiCallOwner; rerank: boolean },
): Promise<{
  candidates: Array<EntityEmbeddingCandidate & { reranked: boolean }>;
  unavailable: boolean;
}> {
  if (query.trim().length < SEMANTIC_MIN_QUERY_LENGTH)
    return { candidates: [], unavailable: false };
  const embedding = await withTrace(
    TraceNames.service("semanticSearch", "embedQuery"),
    () => embedQuery(query, { db, ...options.owner }),
  );
  if (!semanticEmbeddingsConfigured() || !embedding)
    return { candidates: [], unavailable: true };

  const shouldRerank = options.rerank && !preparingWithoutProviders();
  const fetchLimit = shouldRerank
    ? Math.min(Math.max(limit * 3, 18), 40)
    : limit;
  const scan = await withTrace(
    TraceNames.service("semanticSearch", "vectorLookup"),
    () =>
      findSemanticEntityCandidates(db, productionVectorStore, embedding, {
        entityKinds: [entityKind],
        limit: fetchLimit,
      }),
  );

  if (shouldRerank && scan.candidates.length > 0) {
    const reranked = await rerankContexts(
      query,
      scan.candidates.map((candidate) =>
        [
          candidate.title,
          candidate.subtitle,
          candidate.body,
          candidate.imageText,
        ]
          .filter(Boolean)
          .join("\n"),
      ),
      {
        db,
        topK: limit,
        runId: options.owner?.runId,
        interactive: options.owner?.interactive,
        operation: `${entityKind}Candidates`,
      },
    );
    if (reranked) {
      return {
        candidates: reranked.flatMap((hit) => {
          const candidate = scan.candidates[hit.index];
          return candidate
            ? [{ ...candidate, similarity: hit.score, reranked: true }]
            : [];
        }),
        unavailable: false,
      };
    }
  }

  return {
    candidates: scan.candidates
      .slice(0, limit)
      .map((candidate) => ({ ...candidate, reranked: false })),
    unavailable: false,
  };
}

function rankRowsByRef<Row extends { entityKind: string; entityId: string }>(
  refs: ReadonlyArray<EntityEmbeddingCandidate & { reranked: boolean }>,
  rows: readonly Row[],
): { row: Row; similarity: number; reranked: boolean }[] {
  const rowByRef = new Map(
    rows.map((row) => [`${row.entityKind}:${row.entityId}`, row] as const),
  );
  return refs.flatMap((ref) => {
    const row = rowByRef.get(`${ref.entityKind}:${ref.entityId}`);
    return row
      ? [{ row, similarity: ref.similarity, reranked: ref.reranked }]
      : [];
  });
}

async function semanticCandidates<Hit extends InternalSearchCandidate>(
  db: Database,
  query: string,
  limit: number,
  entityKind: SearchableEntity,
  readHits: (
    db: Database,
    refs: readonly EntityEmbeddingCandidate[],
  ) => Promise<Hit[]>,
  options: { owner?: AiCallOwner; rerank: boolean },
): Promise<
  SemanticCandidate<Hit>[] | ReturnType<typeof optionalAiUnavailable>
> {
  try {
    const scan = await scanSemanticRefs(db, query, limit, entityKind, options);
    const refs = scan.candidates;
    const hits = await readHits(db, refs);
    const { provider, model } = getSemanticEmbeddingConfig();
    const candidates = rankRowsByRef(refs, hits).map(
      ({ row: hit, similarity, reranked }) => ({
        item: { ...hit, name: hit.title },
        similarity,
        reranked,
        reason: `Semantic ${provider}/${model}`,
      }),
    );
    if (scan.unavailable && !candidates.length) markPreparationIncomplete();
    return candidates;
  } catch (error) {
    markPreparationIncomplete();
    log.warn(`${entityKind}-candidates failed`, {
      query,
      message: getErrorMessage(error),
    });
    return optionalAiUnavailable(error);
  }
}

/**
 * Field rosters run inside provider-free preparation and consume canonical
 * candidate text without display hydration or interactive reranking.
 */
export const semanticEntityCandidates = (
  db: Database,
  query: string,
  limit: number,
  entityKind: SearchableEntity,
  owner?: AiCallOwner,
) =>
  semanticCandidates(db, query, limit, entityKind, readSearchHitRefs, {
    owner,
    rerank: false,
  });

/** Interactive/agent product lookup with cross-encoder reranking. */
export const semanticProductCandidates = (
  db: Database,
  query: string,
  limit: number,
  owner?: AiCallOwner,
): Promise<
  SemanticProductCandidate[] | ReturnType<typeof optionalAiUnavailable>
> =>
  semanticCandidates(db, query, limit, "product", hydrateSearchHitRefs, {
    owner,
    rerank: true,
  });
