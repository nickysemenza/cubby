import type { Database } from "~/server/db";
import { getSemanticEmbeddingConfig } from "~/server/generic/embedding/service/semantic/config";
import {
  embedTexts,
  semanticEmbeddingsConfigured,
} from "~/server/generic/embedding/service/semantic/embeddings";
import {
  productionVectorStore,
  type VectorStorePort,
} from "~/server/generic/embedding/service/semantic/vector-store";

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
  const { scheduleMachineryPass } = await import("~/server/kernel/api");
  const { EMBEDDING_SYNC_KEY, embeddingSyncPass } =
    await import("~/server/generic/embedding/module");
  await scheduleMachineryPass(db, embeddingSyncPass, {
    key: EMBEDDING_SYNC_KEY,
    memberRequested: options?.memberRequested,
  });
}

/** Schedule the singleton `photo-embedding.sync` pass to drain pending photo vectors and tombstones. */
export async function schedulePhotoEmbeddingSync(
  db: Database,
  options?: { memberRequested?: boolean },
): Promise<void> {
  const { scheduleMachineryPass } = await import("~/server/kernel/api");
  const { EMBEDDING_SYNC_KEY, photoEmbeddingSyncPass } =
    await import("~/server/generic/embedding/module");
  await scheduleMachineryPass(db, photoEmbeddingSyncPass, {
    key: EMBEDDING_SYNC_KEY,
    memberRequested: options?.memberRequested,
  });
}
