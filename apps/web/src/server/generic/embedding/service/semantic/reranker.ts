import type { RunId } from "@cubby/schemas/identifiers";
import type { AiUsageTransport } from "@cubby/schemas/telemetry";
import { getErrorMessage } from "@cubby/shared";
import {
  gatewayBaseURL,
  type GatewayResponseInfo,
} from "@cubby/shared/ai/gateway-request";
import { DEFAULT_RERANKER_MODEL } from "@cubby/shared/ai/models";
import { createLogger } from "@cubby/worker-tracing";
import { z } from "zod";

import {
  cachedCall,
  gatewayConfigured,
  gatewayFetch,
  type GatewayMetadata,
} from "~/server/ai/gateway";
import { SEARCH_RERANK_FEATURE } from "~/server/ai/policy/features";
import { recordFeatureUsage } from "~/server/ai/usage";
import type { Database } from "~/server/db";
import { TraceNames, withTrace } from "~/server/observability/tracing";

const log = createLogger("search-rerank");

// `@cf/baai/bge-reranker-base` accepts up to 512 tokens across (query + context).
// Bounding query + context in characters keeps every pair comfortably inside
// the window without loading a tokenizer on interactive search paths.
const MAX_QUERY_CHARS = 320;
const MAX_CONTEXT_CHARS = 1200;

const rerankEntrySchema = z.object({
  id: z.number().int().nonnegative(),
  score: z.number().finite(),
});

const rerankPayloadSchema = z.object({
  response: z.array(rerankEntrySchema),
});

export interface RerankHit {
  index: number;
  score: number;
}

export interface RerankerPorts {
  readonly configured: () => boolean;
  readonly fetchFor: (
    metadata: GatewayMetadata,
    observers: {
      onTransport?: (transport: "gateway" | "chatgpt") => void;
      onResponse?: (info: GatewayResponseInfo) => void;
    },
  ) => typeof fetch;
}

const productionRerankerPorts: RerankerPorts = {
  configured: gatewayConfigured,
  fetchFor: (metadata, observers) =>
    gatewayFetch("workers-ai", {
      ...cachedCall({ metadata }),
      ...observers,
    }),
};

function clipText(text: string, maxChars: number): string {
  const collapsed = text.trim().replace(/\s+/g, " ");
  return collapsed.length <= maxChars
    ? collapsed
    : collapsed.slice(0, maxChars).trimEnd();
}

function parseRerankResponse(json: unknown, contextCount: number): RerankHit[] {
  const inner =
    json &&
    typeof json === "object" &&
    "result" in json &&
    json.result &&
    typeof json.result === "object"
      ? json.result
      : json;
  const parsed = rerankPayloadSchema.parse(inner);
  return parsed.response
    .filter((entry) => entry.id >= 0 && entry.id < contextCount)
    .map((entry) => ({ index: entry.id, score: entry.score }))
    .sort((left, right) => right.score - left.score);
}

/**
 * Cross-encoder rerank over candidate document texts using Workers AI
 * `@cf/baai/bge-reranker-base`. Returns `null` when unavailable or if the
 * upstream call fails so interactive callers fall back to ANN cosine order.
 */
export async function rerankContexts(
  query: string,
  contexts: readonly string[],
  opts?: {
    topK?: number;
    db?: Database;
    runId?: RunId;
    operation?: string;
    interactive?: boolean;
  },
  ports: RerankerPorts = productionRerankerPorts,
): Promise<RerankHit[] | null> {
  const trimmedQuery = clipText(query, MAX_QUERY_CHARS);
  if (!trimmedQuery || contexts.length === 0 || !ports.configured())
    return null;

  const operation = opts?.operation ?? "rerank";
  const topK = Math.min(
    Math.max(opts?.topK ?? contexts.length, 1),
    contexts.length,
  );
  const clippedContexts = contexts.map((text) => ({
    text: clipText(text, MAX_CONTEXT_CHARS),
  }));

  return withTrace(TraceNames.api("rerank", operation), async (span) => {
    span.setAttributes({
      "ai.provider": "cloudflare",
      "ai.model": DEFAULT_RERANKER_MODEL,
      "ai.input_count": clippedContexts.length,
    });
    const startedAt = performance.now();
    let transport: AiUsageTransport = "unknown";
    let gateway: GatewayResponseInfo | undefined;
    const metadata: GatewayMetadata = {
      feature: SEARCH_RERANK_FEATURE.feature,
      operation,
    };

    try {
      const response = await ports.fetchFor(metadata, {
        onTransport: (selected) => {
          transport = selected;
        },
        onResponse: (info) => {
          gateway = info;
        },
      })(`${gatewayBaseURL("workers-ai")}/run/${DEFAULT_RERANKER_MODEL}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          query: trimmedQuery,
          contexts: clippedContexts,
          top_k: topK,
        }),
      });
      if (!response.ok) {
        const body = await response.text().catch(() => "");
        throw new Error(`Reranker failed (HTTP ${response.status}): ${body}`);
      }
      const hits = parseRerankResponse(
        await response.json(),
        clippedContexts.length,
      );
      if (opts?.db) {
        await recordFeatureUsage(
          {
            feature: SEARCH_RERANK_FEATURE.feature,
            model: DEFAULT_RERANKER_MODEL,
          },
          {
            db: opts.db,
            runId: opts.runId,
            operation,
          },
          {
            transport,
            durationMs: Math.round(performance.now() - startedAt),
            cacheStatus: "none",
            gatewayLogId: gateway?.gatewayLogId,
            gatewayCacheStatus: gateway?.gatewayCacheStatus,
            applicationCacheStatus: "none",
          },
        );
      }
      return hits;
    } catch (error) {
      log.warn("search rerank failed; falling back to ANN order", {
        operation,
        message: getErrorMessage(error),
      });
      if (opts?.db) {
        await recordFeatureUsage(
          {
            feature: SEARCH_RERANK_FEATURE.feature,
            model: DEFAULT_RERANKER_MODEL,
          },
          {
            db: opts.db,
            runId: opts.runId,
            operation,
          },
          {
            transport,
            durationMs: Math.round(performance.now() - startedAt),
            status: "failed",
            cacheStatus: "none",
            gatewayLogId: gateway?.gatewayLogId,
            gatewayCacheStatus: gateway?.gatewayCacheStatus,
            applicationCacheStatus: "none",
          },
        ).catch(() => {
          // SILENT: failed-usage telemetry must not mask the rerank fallback.
        });
      }
      return null;
    }
  });
}
