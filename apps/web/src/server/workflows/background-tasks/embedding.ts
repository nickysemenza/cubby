import type { Database } from "~/server/db";
import {
  EMBEDDING_SYNC_KEY,
  EMBEDDING_SYNC_PASS,
  getSemanticEmbeddingConfig,
  PHOTO_EMBEDDING_SYNC_PASS,
} from "~/server/generic/embedding/service/semantic/config";
import {
  embedTexts,
  semanticEmbeddingsConfigured,
} from "~/server/generic/embedding/service/semantic/embeddings";
import {
  productionVectorStore,
  type VectorStorePort,
} from "~/server/generic/embedding/service/semantic/vector-store";
import { scheduleMachineryPass } from "~/server/kernel/api";

export interface EmbeddingRefreshPort {
  readonly configured: () => boolean;
  readonly embed: typeof embedTexts;
  readonly config: typeof getSemanticEmbeddingConfig;
  readonly vectorStore: VectorStorePort;
}

export const productionEmbeddingRefreshPort: EmbeddingRefreshPort = {
  configured: semanticEmbeddingsConfigured,
  embed: embedTexts,
  config: getSemanticEmbeddingConfig,
  vectorStore: productionVectorStore,
};

/** Schedule the singleton `embedding.sync` pass to drain pending documents and tombstones. */
export async function scheduleEmbeddingSync(
  db: Database,
  options?: { memberRequested?: boolean },
): Promise<void> {
  await scheduleMachineryPass(db, EMBEDDING_SYNC_PASS, {
    key: EMBEDDING_SYNC_KEY,
    memberRequested: options?.memberRequested,
  });
}

/** Schedule the singleton `photo-embedding.sync` pass to drain pending photo vectors and tombstones. */
export async function schedulePhotoEmbeddingSync(
  db: Database,
  options?: { memberRequested?: boolean },
): Promise<void> {
  await scheduleMachineryPass(db, PHOTO_EMBEDDING_SYNC_PASS, {
    key: EMBEDDING_SYNC_KEY,
    memberRequested: options?.memberRequested,
  });
}
