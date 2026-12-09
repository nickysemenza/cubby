import type { Database } from "~/server/db";
import { repositoryAfterCommit } from "~/server/db/repository-access.boundary";
import { getSemanticEmbeddingConfig } from "~/server/generic/embedding/service/semantic/config";
import {
  embedTexts,
  semanticEmbeddingsConfigured,
} from "~/server/generic/embedding/service/semantic/embeddings";
import {
  productionVectorStore,
  type VectorStorePort,
} from "~/server/generic/embedding/service/semantic/vector-store";
import {
  BACKGROUND_JOB_MESSAGE_VERSION,
  enqueueBackgroundJob,
} from "~/server/worker/background-jobs";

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

/** Schedule the direct `embedding_sync` job to drain pending documents and tombstones. */
export async function scheduleEmbeddingSync(
  db: Database,
  _options?: { memberRequested?: boolean },
): Promise<void> {
  await repositoryAfterCommit(
    db,
    async () => {
      await enqueueBackgroundJob({
        version: BACKGROUND_JOB_MESSAGE_VERSION,
        kind: "embedding_sync",
      });
    },
    "embedding_sync",
  );
}

/** Schedule the direct `photo_embedding_sync` job to drain pending photo vectors and tombstones. */
export async function schedulePhotoEmbeddingSync(
  db: Database,
  _options?: { memberRequested?: boolean },
): Promise<void> {
  await repositoryAfterCommit(
    db,
    async () => {
      await enqueueBackgroundJob({
        version: BACKGROUND_JOB_MESSAGE_VERSION,
        kind: "photo_embedding_sync",
      });
    },
    "photo_embedding_sync",
  );
}
