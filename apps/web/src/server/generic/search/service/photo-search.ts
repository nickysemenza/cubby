import type {
  DocumentSearchInput,
  RelatedSearchOut,
} from "@cubby/schemas/search";

import type { Database } from "~/server/db";
import { readMatchedPhotos } from "~/server/generic/embedding/repo/photo-embedding";
import {
  embedQuery,
  optionalAiUnavailable,
} from "~/server/generic/embedding/service/semantic/embeddings";
import { productionVectorStore } from "~/server/generic/embedding/service/semantic/vector-store";

export async function searchPhotos(
  db: Database,
  input: DocumentSearchInput,
): Promise<RelatedSearchOut> {
  if (!productionVectorStore.configured())
    return { status: "unavailable", results: [] };
  try {
    const embedding = await embedQuery(input.query, { db, interactive: true });
    if (!embedding) return { status: "unavailable", results: [] };
    const matches = await productionVectorStore.query(embedding, {
      entityKinds: ["photo"],
      topK: input.limit * 2,
    });
    const photos = await readMatchedPhotos(
      db,
      matches.map((match) => match.id),
    );
    return {
      status: "ready",
      results: photos.slice(0, input.limit).map((photo) => ({
        ...photo,
        entityKind: "image",
        subtitle: null,
        typeHint: "photo",
        facts: [],
        matchKind: "semantic",
        matchField: "embedding",
        matchReason: "Visual match",
        matchTerms: [],
      })),
    };
  } catch (error) {
    return { ...optionalAiUnavailable(error), results: [] };
  }
}
