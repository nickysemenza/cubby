import {
  DEFAULT_EMBEDDING_MODEL,
  getEmbeddingModelConfig,
  type SupportedEmbeddingModel,
} from "@cubby/schemas/values/ai/models";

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
