import {
  similarEntityPairs,
  type SimilarEntitiesInput,
  type SimilarEntitiesOut,
  type SearchableEntity,
} from "@cubby/schemas/search";

import type { Database } from "~/server/db";
import { findSimilarEntities } from "~/server/generic/embedding/repo/entity-embedding";
import { getEmbeddingReadiness } from "~/server/generic/embedding/service/embedding-readiness.service";
import { RELATEDNESS_MIN_SCORE } from "~/server/generic/embedding/service/semantic/constants";
import { productionVectorStore } from "~/server/generic/embedding/service/semantic/vector-store";
import { hydrateSearchHitRefs } from "~/server/generic/search/service/search.service";
import { resolveOrThrow } from "~/server/generic/shortcode/repo/shortcode-resolver";

import { rankRowsByRef } from "./semantic-search.service";

/** Shared candidate/readiness/hydration path for public pair search and declared rails. */
export async function findSemanticNeighbours(
  db: Database,
  input: {
    entity: SearchableEntity;
    id: string;
    sourceEntityId?: string;
    target: SearchableEntity;
    limit: number;
  },
): Promise<SimilarEntitiesOut> {
  const source = {
    entityKind: input.entity,
    entityId:
      input.sourceEntityId ??
      (await resolveOrThrow(db, input.entity, input.id)),
  };
  const readiness = await getEmbeddingReadiness(db, source);
  if (readiness !== "ready")
    return {
      source: { entityKind: input.entity, entityId: input.id },
      status: readiness,
      results: [],
    };
  const candidates = await findSimilarEntities(
    db,
    productionVectorStore,
    source,
    {
      targetType: input.target,
      limit: input.limit,
      minSimilarity: RELATEDNESS_MIN_SCORE,
    },
  );
  const hits = await hydrateSearchHitRefs(db, candidates.candidates);
  return {
    source: { entityKind: input.entity, entityId: input.id },
    status: "ready",
    results: rankRowsByRef(candidates.candidates, hits).map(
      ({ row: hit, ref }) => {
        const { entityId: _privateEntityId, ...entity } = hit;
        return { similarity: ref.similarity, entity };
      },
    ),
  };
}

export async function findSimilarEntitiesWorkflow(
  db: Database,
  input: SimilarEntitiesInput,
): Promise<SimilarEntitiesOut> {
  const pair = similarEntityPairs[input.pair];
  if (!pair) throw new Error(`Unsupported relatedness pair: ${input.pair}`);
  return findSemanticNeighbours(db, {
    entity: pair.source,
    id: input.sourceId,
    target: pair.target,
    limit: input.limit,
  });
}
