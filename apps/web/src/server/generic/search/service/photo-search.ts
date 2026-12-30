import type {
  MediaSearchInput,
  SearchDiagnostics,
  SearchHit,
} from "@cubby/schemas/search";
import type { RelatedSearchOut } from "@cubby/schemas/search-related";

import type { Database } from "~/server/db";
import { readMatchedPhotos } from "~/server/generic/embedding/repo/photo-embedding";
import {
  embedQueryWithMeta,
  optionalAiUnavailable,
} from "~/server/generic/embedding/service/semantic/embeddings";
import { productionVectorStore } from "~/server/generic/embedding/service/semantic/vector-store";

import { raceWithSignal } from "./optional-search-deadline";
import { SearchTimings } from "./search-diagnostics";

export async function searchPhotos(
  db: Database,
  input: MediaSearchInput,
  signal?: AbortSignal,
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
    signal?.throwIfAborted();
    const embedding = await raceWithSignal(
      timings.measure("embed", () =>
        embedQueryWithMeta(input.query, { db, interactive: true }),
      ),
      signal,
    );
    if (!embedding)
      return {
        status: "unavailable",
        results: [],
        diagnostics: diagnostics(0),
      };
    cacheStatus = embedding.cacheStatus;
    signal?.throwIfAborted();
    const matches = await raceWithSignal(
      timings.measure("vectorize", () =>
        productionVectorStore.query(embedding.vector, {
          entityKinds: ["photo"],
          topK: input.limit * 2,
        }),
      ),
      signal,
    );
    candidateCount = matches.length;
    signal?.throwIfAborted();
    const photos = await raceWithSignal(
      timings.measure("resolvePhotos", () => readMatchedPhotos(db, matches)),
      signal,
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
    if (signal?.aborted) throw signal.reason;
    return {
      ...optionalAiUnavailable(error),
      results: [],
      diagnostics: diagnostics(0),
    };
  }
}
