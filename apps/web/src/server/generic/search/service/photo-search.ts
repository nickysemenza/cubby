import type {
  DocumentSearchInput,
  RelatedSearchOut,
  SearchDiagnostics,
  SearchHit,
} from "@cubby/schemas/search";

import type { Database } from "~/server/db";
import { readMatchedPhotos } from "~/server/generic/embedding/repo/photo-embedding";
import {
  embedQueryWithMeta,
  optionalAiUnavailable,
} from "~/server/generic/embedding/service/semantic/embeddings";
import { productionVectorStore } from "~/server/generic/embedding/service/semantic/vector-store";

import { SearchTimings } from "./search-diagnostics";

export async function searchPhotos(
  db: Database,
  input: DocumentSearchInput,
): Promise<RelatedSearchOut> {
  const timings = new SearchTimings();
  let cacheStatus: SearchDiagnostics["cacheStatus"] = "none";
  let candidateCount = 0;
  const diagnostics = (returnedCount: number) =>
    timings.diagnostics({
      readPolicy: "strong",
      cacheStatus,
      candidateCount,
      returnedCount,
    });
  if (!productionVectorStore.configured())
    return { status: "unavailable", results: [], diagnostics: diagnostics(0) };
  try {
    const embedding = await timings.measure("embed", () =>
      embedQueryWithMeta(input.query, { db, interactive: true }),
    );
    if (!embedding)
      return {
        status: "unavailable",
        results: [],
        diagnostics: diagnostics(0),
      };
    cacheStatus = embedding.cacheStatus;
    const matches = await timings.measure("vectorize", () =>
      productionVectorStore.query(embedding.vector, {
        entityKinds: ["photo"],
        topK: input.limit * 2,
      }),
    );
    candidateCount = matches.length;
    const photos = await timings.measure("resolvePhotos", () =>
      readMatchedPhotos(db, matches),
    );
    const results = photos
      .slice(0, input.limit)
      .map(({ similarity, ...photo }): SearchHit => ({
        ...photo,
        scores: { vectorSimilarity: similarity },
        entityKind: "image",
        subtitle: null,
        typeHint: "photo",
        facts: [],
        matchKind: "semantic",
        matchField: "embedding",
        matchReason: "Visual match",
        matchTerms: [],
      }));
    return {
      status: "ready",
      results,
      diagnostics: diagnostics(results.length),
    };
  } catch (error) {
    return {
      ...optionalAiUnavailable(error),
      results: [],
      diagnostics: diagnostics(0),
    };
  }
}
