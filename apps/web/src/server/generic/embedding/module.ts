import { WorkPausedError } from "~/server/errors/work-errors";
import { syncEmbeddings } from "~/server/generic/embedding/service/embedding-sync";
import { syncPhotoEmbeddings } from "~/server/generic/embedding/service/photo-embedding-sync";
import {
  produceQueryEmbedding,
  queryEmbeddingSpec,
  semanticEmbeddingsConfigured,
} from "~/server/generic/embedding/service/semantic/embeddings";
import { defineAsk, defineModule, definePass } from "~/server/kernel/declare";

import {
  EMBEDDING_SYNC_KEY,
  EMBEDDING_SYNC_PASS,
  PHOTO_EMBEDDING_SYNC_PASS,
} from "./service/semantic/config";

export { EMBEDDING_SYNC_KEY, EMBEDDING_SYNC_PASS };

/**
 * The retiring kernel's query-embedding Ask over the direct
 * `queryEmbeddingSpec`; `ai/fields` drops it with `server/kernel/` (ADR 0036).
 */
export const queryEmbeddingAsk = defineAsk({
  ...queryEmbeddingSpec,
  gateLane: "catalog",
  schedulingWeight: 2,
  label: "search candidates",
  async admit() {
    if (!semanticEmbeddingsConfigured())
      throw new WorkPausedError("Semantic search is not configured");
  },
  produce: (input, { db, runId }) => produceQueryEmbedding(db, input, runId),
});

/** Single-writer pass that drains pending SearchDocument embeddings and vector tombstones. */
export const embeddingSyncPass = definePass({
  name: EMBEDDING_SYNC_PASS,
  continuation: true,
  activeStart: "restart",
  routinePriority: true,
  retryExhausted: true,
  gateLane: "catalog",
  async run(db, cursor, claim) {
    return syncEmbeddings(db, cursor, claim);
  },
});

/** Single-writer pass that drains pending Image multimodal photo vectors and tombstones. */
export const photoEmbeddingSyncPass = definePass({
  name: PHOTO_EMBEDDING_SYNC_PASS,
  continuation: true,
  activeStart: "restart",
  routinePriority: true,
  retryExhausted: true,
  gateLane: "catalog",
  async run(db, cursor, claim) {
    return syncPhotoEmbeddings(db, cursor, claim);
  },
});

export const embeddingKernelModule = defineModule({
  name: "embedding",
  asks: [queryEmbeddingAsk],
  passes: [embeddingSyncPass, photoEmbeddingSyncPass],
});
