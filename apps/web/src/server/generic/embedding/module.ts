import { z } from "zod";

import { SEMANTIC_QUERY_FEATURE } from "~/server/ai/policy/features";
import { formatQueryEmbeddingText } from "~/server/generic/embedding/repo/semantic/hash";
import { defineAsk, defineModule, definePass } from "~/server/kernel/declare";
import { WorkPausedError } from "~/server/kernel/work-errors";

import { getSemanticEmbeddingConfig } from "./service/semantic/config";

export const EMBEDDING_SYNC_PASS = "embedding.sync";
const PHOTO_EMBEDDING_SYNC_PASS = "photo-embedding.sync";
export const EMBEDDING_SYNC_KEY = "default";

const config = getSemanticEmbeddingConfig();

export const queryEmbeddingAsk = defineAsk({
  feature: SEMANTIC_QUERY_FEATURE.feature,
  producer: "embedding",
  gateLane: "catalog",
  schedulingWeight: 2,
  promptVersion: SEMANTIC_QUERY_FEATURE.promptVersion,
  input: z.object({
    text: z
      .string()
      .trim()
      .min(1)
      .transform((text) => text.replace(/\s+/g, " ").toLowerCase()),
    interactive: z.boolean().default(false),
  }),
  output: z.array(z.number().finite()).length(config.dimensions),
  policy: {
    model: config.model,
    parameters: { dimensions: config.dimensions },
    outputRevision: "2",
  },
  label: "search candidates",
  async admit() {
    const { semanticEmbeddingsConfigured } =
      await import("~/server/generic/embedding/service/semantic/embeddings");
    if (!semanticEmbeddingsConfigured())
      throw new WorkPausedError("Semantic search is not configured");
  },
  async produce(input, { db, runId }) {
    const { embedTexts } =
      await import("~/server/generic/embedding/service/semantic/embeddings");
    const [output] = await embedTexts([formatQueryEmbeddingText(input.text)], {
      db,
      config,
      feature: SEMANTIC_QUERY_FEATURE.feature,
      operation: "queryEmbedding",
      interactive: input.interactive,
      ...(runId
        ? {
            runId: (
              await import("@cubby/schemas/identifiers")
            ).runEntityId.parse(runId),
          }
        : {}),
    });
    if (!output) throw new Error("Embedding provider returned no query vector");
    return { output, model: config.model };
  },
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
    return (
      await import("~/server/generic/embedding/service/embedding-sync")
    ).syncEmbeddings(db, cursor, claim);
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
    return (
      await import("~/server/generic/embedding/service/photo-embedding-sync")
    ).syncPhotoEmbeddings(db, cursor, claim);
  },
});

export const embeddingKernelModule = defineModule({
  name: "embedding",
  asks: [queryEmbeddingAsk],
  passes: [embeddingSyncPass, photoEmbeddingSyncPass],
});
