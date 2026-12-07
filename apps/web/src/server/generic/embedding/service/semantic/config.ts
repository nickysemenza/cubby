import {
  DEFAULT_EMBEDDING_MODEL,
  getEmbeddingModelConfig,
  type SupportedEmbeddingModel,
} from "@cubby/shared/ai/models";

export const EMBEDDING_SYNC_PASS = "embedding.sync";
export const PHOTO_EMBEDDING_SYNC_PASS = "photo-embedding.sync";
export const EMBEDDING_SYNC_KEY = "default";

export interface SemanticEmbeddingConfig {
  provider: "cloudflare";
  model: SupportedEmbeddingModel;
  dimensions: number;
}

export function getSemanticEmbeddingConfig(): SemanticEmbeddingConfig {
  const model = DEFAULT_EMBEDDING_MODEL;
  const config = getEmbeddingModelConfig(model);
  return {
    provider: config.provider,
    model,
    dimensions: config.dimensions,
  };
}
