import type { OptionalAiUnavailable } from "@cubby/schemas/ai";
import { runEntityId, type RunId } from "@cubby/schemas/identifiers";
import type { AiUsageTransport } from "@cubby/schemas/telemetry";
import { getErrorMessage } from "@cubby/schemas/values/error-utils";
import { sha256Hex } from "@cubby/schemas/values/sha256";
import { LRUCache } from "lru-cache";
import { z } from "zod";

import { withDirectAnswer } from "~/server/ai/direct-answer";
import {
  markPreparationIncomplete,
  preparingWithoutProviders,
} from "~/server/ai/evaluation-inputs";
import {
  cachedCall,
  gatewayConfigured,
  gatewayFetch,
  type GatewayMetadata,
} from "~/server/ai/gateway";
import type { GatewayPriority } from "~/server/ai/gateway-egress-contract";
import {
  gatewayBaseURL,
  type GatewayResponseInfo,
} from "~/server/ai/gateway-request";
import {
  PHOTO_EMBEDDING_FEATURE,
  SEMANTIC_QUERY_FEATURE,
} from "~/server/ai/policy/features";
import {
  readModelAnswer,
  type DirectAnswerSpec,
} from "~/server/ai/repo/model-answer";
import {
  type EmbeddingObservers,
  orderEmbeddingVectors,
  runEmbeddingFeature,
} from "~/server/ai/run-feature";
import { recordFeatureUsage } from "~/server/ai/usage";
import { afterResponse } from "~/server/cf-env";
import type { Database } from "~/server/db";
import { findPgError } from "~/server/errors/db-errors";
import { formatQueryEmbeddingText } from "~/server/generic/embedding/repo/semantic/hash";
import { createLogger } from "~/server/observability/log";
import { TraceNames, withTrace } from "~/server/observability/tracing";

import { getSemanticEmbeddingConfig } from "./config";
import { productionVectorStore, type VectorStorePort } from "./vector-store";

class AiUpstreamError extends Error {
  readonly detail: string;
  constructor(
    readonly status: number,
    detail: string,
  ) {
    super(`AI upstream request failed (HTTP ${status})`);
    this.name = "AiUpstreamError";
    this.detail = detail;
  }
}

export function optionalAiUnavailable(error: unknown): OptionalAiUnavailable {
  const pgError = findPgError(error);
  const detail =
    error instanceof AiUpstreamError
      ? error.detail
      : pgError
        ? [
            `PostgreSQL ${pgError.code}: ${pgError.message ?? "query failed"}`,
            pgError.detail,
            error instanceof Error ? error.message : null,
          ]
            .filter(Boolean)
            .join("\n")
        : error instanceof Error
          ? error.message
          : String(error);
  return {
    status: "unavailable",
    reason:
      error instanceof AiUpstreamError && error.status === 429
        ? "rate_limited"
        : "upstream_error",
    detail,
  };
}

const openAiShapedDataSchema = z.array(
  z.object({ index: z.number().int(), embedding: z.array(z.number()) }),
);
const workersAiMatrixDataSchema = z.array(z.array(z.number()));

const workersAiEmbeddingsPayloadSchema = z.object({
  data: z.union([openAiShapedDataSchema, workersAiMatrixDataSchema]),
  usage: z
    .object({
      prompt_tokens: z.number().optional(),
      total_tokens: z.number().optional(),
    })
    .optional(),
});

function parseEmbeddingsResponse(json: unknown) {
  const inner =
    json &&
    typeof json === "object" &&
    "result" in json &&
    json.result &&
    typeof json.result === "object"
      ? json.result
      : json;
  const body = workersAiEmbeddingsPayloadSchema.parse(inner);
  const embeddings = body.data.map((item, index) =>
    Array.isArray(item)
      ? { index, vector: item }
      : { index: item.index, vector: item.embedding },
  );
  return {
    embeddings,
    usage: {
      promptTokens: body.usage?.prompt_tokens ?? null,
      totalTokens: body.usage?.total_tokens ?? null,
    },
  };
}

interface EmbeddingFetchOptions {
  readonly priority?: GatewayPriority;
}

export interface EmbeddingPorts {
  /**
   * One fetch per call: the gateway's request metadata is fixed when the
   * transport is built, so it cannot be hoisted to a shared client.
   */
  readonly fetchFor: (
    metadata: GatewayMetadata,
    observers: EmbeddingObservers,
    options?: EmbeddingFetchOptions,
  ) => typeof fetch;
  /** Provider reachability only; `embedTexts` guards on this alone. */
  readonly configured: () => boolean;
  readonly vectorStore: VectorStorePort;
  readonly config: typeof getSemanticEmbeddingConfig;
}

const productionEmbeddingPorts: EmbeddingPorts = {
  // The gateway keys its cache on the request body, so changed text always
  // misses; caching only short-circuits an identical (model, input) pair.
  fetchFor: (metadata, observers, options) =>
    gatewayFetch("workers-ai", {
      ...cachedCall({ metadata }),
      ...observers,
      priority: options?.priority,
    }),
  configured: gatewayConfigured,
  vectorStore: productionVectorStore,
  config: getSemanticEmbeddingConfig,
};

export type QueryEmbeddingResult = {
  vector: number[];
  cacheStatus: "memory" | "edge" | "ask" | "provider";
};

const log = createLogger("query-embedding");
const queryEmbeddingCache = new LRUCache<string, number[]>({
  max: 500,
  ttl: 1000 * 60 * 60,
});
/**
 * Concurrent callers of one query share its provider call, as cached ones do.
 * Keyed with priority so interactive searches never wait behind queued background work.
 */
const pendingQueryEmbeddings = new Map<
  string,
  Promise<QueryEmbeddingResult | null>
>();

/**
 * The one gate every semantic consumer asks. An embedding is only useful if
 * there is somewhere to store and search it: a runtime that reaches the
 * gateway without the Vectorize binding must not report "configured", or the
 * Problems detector flags the whole corpus as missing with no way to clear it.
 */
export function semanticEmbeddingsConfigured(
  ports: EmbeddingPorts = productionEmbeddingPorts,
): boolean {
  return ports.configured() && ports.vectorStore.configured();
}

/**
 * One Workers AI request for the array's uncached texts — `DEFAULT_EMBEDDING_MODEL`
 * batches natively via `input: string[]` with Matryoshka `dimensions: 512`.
 */
export async function embedTexts(
  texts: string[],
  opts?: {
    operation?: string;
    /** A durable refresh must execute the configuration it content-addressed. */
    config?: ReturnType<typeof getSemanticEmbeddingConfig>;
    db?: Database;
    /** The session this search belongs to. With no Run, nobody is assumed to be waiting. */
    runId?: RunId;
    interactive?: boolean;
    feature?: string;
    entity?: { entityKind: string; entityId: string };
    cache?: boolean;
  },
  ports: EmbeddingPorts = productionEmbeddingPorts,
): Promise<number[][]> {
  if (texts.length === 0) return [];
  if (!ports.configured()) {
    throw new Error(
      "Semantic embeddings are not configured: this runtime has no AI_GATEWAY_EGRESS binding.",
    );
  }
  const operation = opts?.operation ?? "embeddings";
  const feature = opts?.feature ?? SEMANTIC_QUERY_FEATURE.feature;

  return withTrace(TraceNames.api("embeddings", operation), async (span) => {
    const config = opts?.config ?? ports.config();
    const priority: GatewayPriority = opts?.interactive
      ? "interactive"
      : "background";
    span.setAttributes({
      "ai.provider": config.provider,
      "ai.model": config.model,
      "ai.dimensions": config.dimensions,
      "ai.input_count": texts.length,
      "ai.priority": priority,
    });
    const metadata: GatewayMetadata = { feature, operation };
    return runEmbeddingFeature(
      { feature, model: config.model },
      {
        texts,
        dimensions: config.dimensions,
        cache: ports === productionEmbeddingPorts && opts?.cache !== false,
        embed: async (batch, observers) => {
          const response = await ports.fetchFor(metadata, observers, {
            priority,
          })(`${gatewayBaseURL("workers-ai")}/run/${config.model}`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              input: batch,
              dimensions: config.dimensions,
            }),
          });
          if (!response.ok) {
            const body = await response.text();
            throw new AiUpstreamError(response.status, body);
          }
          const json: unknown = await response.json();
          return parseEmbeddingsResponse(json);
        },
      },
      {
        db: opts?.db,
        runId: opts?.runId,
        interactive: opts?.interactive,
        operation,
        entity: opts?.entity,
      },
    );
  });
}

type QueryEmbeddingOptions = {
  db?: Database;
  runId?: RunId;
  interactive?: boolean;
};

const queryEmbeddingConfig = getSemanticEmbeddingConfig();

const queryEmbeddingInput = z.object({
  text: z
    .string()
    .trim()
    .min(1)
    .transform((text) => text.replace(/\s+/g, " ").toLowerCase()),
  interactive: z.boolean().default(false),
});
type QueryEmbeddingInput = z.output<typeof queryEmbeddingInput>;

/** The cached `Answer` for one normalized query text (ADR 0036). */
const queryEmbeddingSpec = {
  feature: SEMANTIC_QUERY_FEATURE.feature,
  producer: "embedding",
  promptVersion: SEMANTIC_QUERY_FEATURE.promptVersion,
  input: queryEmbeddingInput,
  output: z.array(z.number().finite()).length(queryEmbeddingConfig.dimensions),
  policy: {
    model: queryEmbeddingConfig.model,
    parameters: { dimensions: queryEmbeddingConfig.dimensions },
    outputRevision: "2",
  },
} satisfies DirectAnswerSpec<QueryEmbeddingInput, number[]>;

/** Embeds one normalized query text with the provider. */
async function produceQueryEmbedding(
  db: Database,
  input: QueryEmbeddingInput,
  runId: string | null | undefined,
): Promise<{ output: number[]; model: string }> {
  const [output] = await embedTexts([formatQueryEmbeddingText(input.text)], {
    db,
    config: queryEmbeddingConfig,
    feature: SEMANTIC_QUERY_FEATURE.feature,
    operation: "queryEmbedding",
    // The vector is already kept as an Answer, at the edge and in memory. The
    // shared cache would add two Durable Object calls somebody waits on.
    cache: false,
    interactive: input.interactive,
    ...(runId ? { runId: runEntityId.parse(runId) } : {}),
  });
  if (!output) throw new Error("Embedding provider returned no query vector");
  return { output, model: queryEmbeddingConfig.model };
}

export async function embedQueryWithMeta(
  query: string,
  opts?: QueryEmbeddingOptions,
): Promise<QueryEmbeddingResult | null> {
  if (!query.trim()) return null;
  const input = queryEmbeddingSpec.input.parse({
    text: query,
    interactive: opts?.interactive,
  });
  const normalized = input.text;
  const priority: GatewayPriority = input.interactive
    ? "interactive"
    : "background";
  const { model, dimensions } = queryEmbeddingConfig;
  return withTrace(
    TraceNames.service("embeddings", "embedQuery"),
    async (span) => {
      span.setAttributes({
        "ai.model": model,
        "ai.dimensions": dimensions,
        "ai.interactive": input.interactive,
        "ai.priority": priority,
      });
      // Preparation may consume a stored vector, but cannot claim or produce it.
      if (preparingWithoutProviders()) {
        const answerStartedAt = performance.now();
        const vector = opts?.db
          ? ((await readModelAnswer(opts.db, queryEmbeddingSpec, input))
              ?.output ?? null)
          : null;
        span.setAttributes({
          "ai.cache_status": vector ? "ask" : "miss",
          "ai.answer_lookup_ms": Math.round(
            performance.now() - answerStartedAt,
          ),
          "ai.provider_ms": 0,
        });
        if (!vector) markPreparationIncomplete();
        return vector ? { vector, cacheStatus: "ask" } : null;
      }
      if (!semanticEmbeddingsConfigured()) {
        span.setAttribute("ai.cache_status", "unconfigured");
        return null;
      }
      const cacheKey = JSON.stringify([model, dimensions, normalized]);
      const cached = queryEmbeddingCache.get(cacheKey);
      if (cached) {
        span.setAttributes({
          "ai.cache_status": "memory",
          "ai.answer_lookup_ms": 0,
          "ai.provider_ms": 0,
        });
        return { vector: cached, cacheStatus: "memory" };
      }
      const interactivePendingKey = JSON.stringify([
        model,
        dimensions,
        normalized,
        "interactive",
      ]);
      const pendingKey =
        priority === "interactive"
          ? interactivePendingKey
          : JSON.stringify([model, dimensions, normalized, priority]);
      const pending =
        priority === "interactive"
          ? pendingQueryEmbeddings.get(interactivePendingKey)
          : (pendingQueryEmbeddings.get(interactivePendingKey) ??
            pendingQueryEmbeddings.get(pendingKey));
      if (pending) {
        const result = await pending;
        span.setAttributes({
          "ai.cache_status": result?.cacheStatus ?? "miss",
          "ai.deduped": true,
        });
        return result;
      }

      async function load(): Promise<QueryEmbeddingResult | null> {
        // SAFETY: Workers exposes its default Cache on CacheStorage. Browsers omit this property.
        const edge =
          typeof caches !== "undefined" && "default" in caches
            ? (caches.default as Cache)
            : undefined;
        const url = edge
          ? `https://query-embeddings.invalid/${encodeURIComponent(model)}/${dimensions}/${await sha256Hex(normalized)}`
          : undefined;
        if (edge && url) {
          const edgeStartedAt = performance.now();
          try {
            const response = await edge.match(url);
            if (response) {
              const vector = queryEmbeddingSpec.output.parse(
                await response.json(),
              );
              queryEmbeddingCache.set(cacheKey, vector);
              span.setAttributes({
                "ai.cache_status": "edge",
                "ai.edge_lookup_ms": Math.round(
                  performance.now() - edgeStartedAt,
                ),
                "ai.answer_lookup_ms": 0,
                "ai.provider_ms": 0,
              });
              return { vector, cacheStatus: "edge" };
            }
          } catch (error) {
            log.warn("Query embedding edge cache read failed", {
              message: getErrorMessage(error),
            });
          }
          span.setAttribute(
            "ai.edge_lookup_ms",
            Math.round(performance.now() - edgeStartedAt),
          );
        }
        const db = opts?.db;
        if (!db) {
          span.setAttribute("ai.cache_status", "miss");
          return null;
        }
        let produced = false;
        let answerLookupMs = 0;
        let providerMs = 0;
        const answerStartedAt = performance.now();
        const vector = await withDirectAnswer(
          db,
          {
            ...queryEmbeddingSpec,
            produce: async (request, owner) => {
              produced = true;
              answerLookupMs = Math.round(performance.now() - answerStartedAt);
              const providerStartedAt = performance.now();
              try {
                return await produceQueryEmbedding(db, request, owner.runId);
              } finally {
                providerMs = Math.round(performance.now() - providerStartedAt);
              }
            },
          },
          input,
          { runId: opts?.runId ?? null },
        );
        const answerTotalMs = Math.round(performance.now() - answerStartedAt);
        if (!produced) answerLookupMs = answerTotalMs;
        const answerPersistMs = produced
          ? Math.max(0, answerTotalMs - answerLookupMs - providerMs)
          : 0;
        const cacheStatus: QueryEmbeddingResult["cacheStatus"] = produced
          ? "provider"
          : "ask";
        span.setAttributes({
          "ai.cache_status": cacheStatus,
          "ai.answer_lookup_ms": answerLookupMs,
          "ai.provider_ms": providerMs,
          "ai.answer_persist_ms": answerPersistMs,
        });
        queryEmbeddingCache.set(cacheKey, vector);
        if (edge && url) {
          await afterResponse(async () => {
            try {
              await edge.put(
                url,
                Response.json(vector, {
                  headers: { "Cache-Control": "max-age=86400" },
                }),
              );
            } catch (error) {
              log.warn("Query embedding edge cache write failed", {
                message: getErrorMessage(error),
              });
            }
          });
        }
        return { vector, cacheStatus };
      }
      if (!opts?.db) return load();
      const request = load().finally(() => {
        if (pendingQueryEmbeddings.get(pendingKey) === request) {
          pendingQueryEmbeddings.delete(pendingKey);
        }
      });
      pendingQueryEmbeddings.set(pendingKey, request);
      return request;
    },
  );
}

export async function embedQuery(
  query: string,
  opts?: QueryEmbeddingOptions,
): Promise<number[] | null> {
  return (await embedQueryWithMeta(query, opts))?.vector ?? null;
}

export interface MultimodalImageInput {
  base64: string;
  mimeType: string;
}

/**
 * Embed one or more JPEG/PNG images into the shared 512d `DEFAULT_EMBEDDING_MODEL`
 * multimodal vector space via Workers AI + AI Gateway.
 */
export async function embedImages(
  images: readonly MultimodalImageInput[],
  opts?: {
    db?: Database;
    runId?: RunId;
    operation?: string;
    config?: ReturnType<typeof getSemanticEmbeddingConfig>;
    entity?: { entityKind: "image"; entityId: string };
  },
  ports: EmbeddingPorts = productionEmbeddingPorts,
): Promise<number[][]> {
  if (images.length === 0) return [];
  if (!ports.configured()) {
    throw new Error("Workers AI gateway is not configured");
  }
  const config = opts?.config ?? ports.config();
  const operation = opts?.operation ?? "embedImages";
  const feature = PHOTO_EMBEDDING_FEATURE.feature;
  const vectorSchema = z.array(z.number().finite()).length(config.dimensions);

  return withTrace(TraceNames.api("embeddings", operation), async (span) => {
    span.setAttributes({
      "ai.provider": config.provider,
      "ai.model": config.model,
      "ai.dimensions": config.dimensions,
      "ai.input_count": images.length,
    });
    const startedAt = performance.now();
    let transport: AiUsageTransport = "unknown";
    let gateway: GatewayResponseInfo | undefined;
    const metadata: GatewayMetadata = { feature, operation };

    const recordUsage = async (
      usage: { inputTokens: number | null } | { status: "failed" },
    ) => {
      if (!opts?.db) return;
      await recordFeatureUsage(
        PHOTO_EMBEDDING_FEATURE,
        { db: opts.db, runId: opts.runId, operation, entity: opts.entity },
        {
          ...usage,
          transport,
          durationMs: Math.round(performance.now() - startedAt),
          cacheStatus: "none",
          gatewayLogId: gateway?.gatewayLogId,
          gatewayCacheStatus: gateway?.gatewayCacheStatus,
          applicationCacheStatus: "none",
        },
      );
    };

    try {
      const response = await ports.fetchFor(metadata, {
        onTransport: (selected) => {
          transport = selected;
        },
        onResponse: (info) => {
          gateway = info;
        },
      })(`${gatewayBaseURL("workers-ai")}/run/${config.model}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          messages: images.map((item) => [
            {
              role: "user",
              content: [
                {
                  type: "image_url",
                  image_url: {
                    url: `data:${item.mimeType};base64,${item.base64}`,
                  },
                },
              ],
            },
          ]),
          dimensions: config.dimensions,
        }),
      });
      if (!response.ok) {
        const body = await response.text();
        throw new AiUpstreamError(response.status, body);
      }
      const json: unknown = await response.json();
      const parsed = parseEmbeddingsResponse(json);
      const ordered = orderEmbeddingVectors(
        parsed.embeddings,
        images.length,
      ).map((vector) => vectorSchema.parse(vector));
      await recordUsage({
        inputTokens:
          parsed.usage.promptTokens ?? parsed.usage.totalTokens ?? null,
      });
      return ordered;
    } catch (error) {
      await recordUsage({ status: "failed" }).catch(() => {
        // SILENT: failed-usage telemetry must not mask the embedding error.
      });
      throw error;
    }
  });
}
