import {
  type AiModelPricing,
  type AiModelPricingSnapshot,
  type AiModelPricingSnapshotStore,
  type AiTokenUsage,
  createAiModelPricing,
  DEFAULT_AI_MODEL_PRICING_SNAPSHOT_MAX_AGE_MS,
  estimateAiUsageCost,
  parseAiModelPricingSnapshot,
  priceAiUsage,
} from "@cubby/schemas/values/ai/pricing";
import { getErrorMessage } from "@cubby/schemas/values/error-utils";

import {
  afterResponse,
  getCronGateNamespace,
  getTestAiGateway,
} from "~/server/cf-env";
import { retryDoCall } from "~/server/lib/do-retry";
import { getCronGateStubFromNamespace } from "~/server/machinery/cron-gate/client";
import type { CronGateRpc } from "~/server/machinery/cron-gate/rpc";
import { createLogger } from "~/server/observability/log";

const log = createLogger("ai/models");

const AI_MODEL_PRICING_SETTING_KEY = "aiModelPricingSnapshot" as const;
const EDGE_CACHE_TTL_SECONDS = 60 * 60;
const CRON_REFRESH_TIMEOUT_MS = 10_000;
const CRON_MIN_REFRESH_INTERVAL_MS = 50 * 60_000;

type AiModelPricingCronGateStub = Pick<
  CronGateRpc,
  "getSetting" | "setSetting"
>;

export function aiModelPricingEdgeCacheUrl(modelSetHash: string): string {
  return `https://ai-model-pricing.invalid/v1/snapshot/${encodeURIComponent(modelSetHash)}`;
}

function getDefaultEdgeCache(): Cache | undefined {
  // SAFETY: Workers exposes its default Cache on CacheStorage. Node/browsers omit it.
  return typeof caches !== "undefined" && "default" in caches
    ? (caches.default as Cache)
    : undefined;
}

function resolveCronGateStub(): AiModelPricingCronGateStub | null {
  const ns = getCronGateNamespace();
  if (!ns) return null;
  if (typeof ns.getByName === "function") {
    return ns.getByName("household", { locationHint: "wnam" });
  }
  if (typeof ns.idFromName === "function" && typeof ns.get === "function") {
    return getCronGateStubFromNamespace(ns);
  }
  return null;
}

interface ServerAiModelPricingStoreOptions {
  getEdgeCache?: () => Cache | undefined;
  getCronGate?: () => AiModelPricingCronGateStub | null;
  snapshotMaxAgeMs?: number;
  edgeCacheTtlSeconds?: number;
  now?: () => number;
  scheduleBackground?: (work: () => Promise<void>) => Promise<void>;
}

/**
 * Two-layer out-of-band snapshot store for projected `<5 KB` pricing JSON:
 * 1. `caches.default` keyed by `modelSetHash` (sub-1ms edge read, zero DO RPC).
 * 2. `CronGateDO` (`household_setting`) durable SQLite row (zero Neon wake).
 */
function createServerAiModelPricingSnapshotStore(
  options: ServerAiModelPricingStoreOptions = {},
): AiModelPricingSnapshotStore {
  const getEdgeCache = options.getEdgeCache ?? getDefaultEdgeCache;
  const getCronGate = options.getCronGate ?? resolveCronGateStub;
  const snapshotMaxAgeMs =
    options.snapshotMaxAgeMs ?? DEFAULT_AI_MODEL_PRICING_SNAPSHOT_MAX_AGE_MS;
  const edgeCacheTtlSeconds =
    options.edgeCacheTtlSeconds ?? EDGE_CACHE_TTL_SECONDS;
  const now = options.now ?? (() => Date.now());
  const scheduleBackground = options.scheduleBackground ?? afterResponse;

  async function putEdgeCache(
    edge: Cache,
    snapshot: AiModelPricingSnapshot,
  ): Promise<void> {
    const ageMs = Math.max(0, now() - snapshot.fetchedAt);
    const remainingSeconds = Math.floor((snapshotMaxAgeMs - ageMs) / 1000);
    if (remainingSeconds <= 0) return;
    const maxAgeSeconds = Math.min(edgeCacheTtlSeconds, remainingSeconds);
    try {
      await edge.put(
        aiModelPricingEdgeCacheUrl(snapshot.modelSetHash),
        Response.json(snapshot, {
          headers: { "Cache-Control": `max-age=${maxAgeSeconds}` },
        }),
      );
    } catch (error) {
      log.warn("ai model pricing edge cache write failed", {
        message: getErrorMessage(error),
      });
    }
  }

  return {
    async read(modelSetHash: string): Promise<AiModelPricingSnapshot | null> {
      const edge = getEdgeCache();
      if (edge) {
        try {
          const response = await edge.match(
            aiModelPricingEdgeCacheUrl(modelSetHash),
          );
          if (response) {
            const parsed = parseAiModelPricingSnapshot(await response.json(), {
              expectedModelSetHash: modelSetHash,
              maxAgeMs: snapshotMaxAgeMs,
              now: now(),
            });
            if (parsed) return parsed;
          }
        } catch (error) {
          log.warn("ai model pricing edge cache read failed", {
            message: getErrorMessage(error),
          });
        }
      }

      const cronGate = getCronGate();
      if (cronGate && typeof cronGate.getSetting === "function") {
        try {
          const raw = await retryDoCall(
            () => cronGate.getSetting(AI_MODEL_PRICING_SETTING_KEY),
            { maxAttempts: 2 },
          );
          if (raw) {
            const parsed = parseAiModelPricingSnapshot(raw, {
              expectedModelSetHash: modelSetHash,
              maxAgeMs: snapshotMaxAgeMs,
              now: now(),
            });
            if (parsed) {
              if (edge) {
                await scheduleBackground(() => putEdgeCache(edge, parsed));
              }
              return parsed;
            }
          }
        } catch (error) {
          log.warn("ai model pricing CronGate read failed", {
            message: getErrorMessage(error),
          });
        }
      }

      return null;
    },

    async write(snapshot: AiModelPricingSnapshot): Promise<void> {
      const cronGate = getCronGate();
      if (cronGate && typeof cronGate.setSetting === "function") {
        try {
          await retryDoCall(
            () =>
              cronGate.setSetting(
                AI_MODEL_PRICING_SETTING_KEY,
                JSON.stringify(snapshot),
                { nowMs: snapshot.fetchedAt },
              ),
            { maxAttempts: 2 },
          );
        } catch (error) {
          log.warn("ai model pricing CronGate write failed", {
            message: getErrorMessage(error),
          });
        }
      }

      const edge = getEdgeCache();
      if (edge) {
        await scheduleBackground(() => putEdgeCache(edge, snapshot));
      }
    },
  };
}

interface ServerAiModelPricingOptions extends ServerAiModelPricingStoreOptions {
  fetch?: typeof globalThis.fetch;
  onError?: (error: Error) => void;
  timeoutMs?: number;
  ttlMs?: number;
  failureBackoffMs?: number;
  modelSetHash?: string;
}

/**
 * Isolate-local pricing client layered in front of `caches.default` and
 * `CronGateDO`, falling back to `models.dev` only when no valid projected
 * snapshot exists for the declared `AI_MODELS` set.
 */
export function createServerAiModelPricing(
  options: ServerAiModelPricingOptions = {},
) {
  const snapshotStore = createServerAiModelPricingSnapshotStore(options);
  return createAiModelPricing({
    // The harness owns catalog transport too; pricing and paid admission still
    // use the official client and the same unknown-price refusal.
    fetch:
      options.fetch ??
      ((input, init) => {
        const gateway = getTestAiGateway();
        return gateway ? gateway.fetch(input, init) : fetch(input, init);
      }),
    onError:
      options.onError ??
      ((error) => {
        // Never fail the caller: pricing is telemetry, and an unpriced row is
        // already a visible state on the /ai Usage tab.
        log.error("models.dev pricing catalog unavailable", { error });
      }),
    onStoreError: (error) => {
      log.warn("ai model pricing snapshot store error", {
        message: error.message,
      });
    },
    timeoutMs: options.timeoutMs,
    ttlMs: options.ttlMs,
    failureBackoffMs: options.failureBackoffMs,
    snapshotMaxAgeMs: options.snapshotMaxAgeMs,
    modelSetHash: options.modelSetHash,
    snapshotStore,
    now: options.now,
  });
}

// One live pricing client per isolate: warm memory cache -> caches.default ->
// CronGateDO projected snapshot (<5 KB) -> single-flight models.dev fallback.
const pricing = createServerAiModelPricing();

/**
 * What one recorded call cost, or `null` when the model is unknown, the
 * recorded provider disagrees with it, no token counts were reported, or the
 * live catalog cannot price the exact token classes (including while it is
 * unavailable). See `estimateAiUsageCost`.
 */
export async function estimateAiUsageCostUsd(
  provider: string,
  model: string,
  usage: AiTokenUsage,
): Promise<number | null> {
  return estimateAiUsageCost(await pricing.current(), provider, model, usage);
}

export async function snapshotAiUsagePrice(
  provider: string,
  model: string,
  usage: AiTokenUsage,
) {
  return priceAiUsage(await pricing.current(), provider, model, usage);
}

/** Current live models.dev pricing snapshot paired with per-model rate provenance. */
export async function currentAiModelPricingSnapshot(): Promise<AiModelPricing | null> {
  return pricing.current();
}

/**
 * Refreshes the projected `models.dev` snapshot in `CronGateDO` and the edge
 * cache out of band (called by the hourly scheduled Worker invocation).
 * Skips when no writable `CronGateDO` stub is bound or when a valid snapshot
 * for the current `AI_MODELS` set is already fresher than `minAgeMs`.
 */
export async function refreshAiModelPricingSnapshot(options?: {
  minAgeMs?: number;
  timeoutMs?: number;
}): Promise<AiModelPricing | null> {
  const cronGate = resolveCronGateStub();
  if (!cronGate || typeof cronGate.setSetting !== "function") return null;
  return pricing.refresh({
    minAgeMs: options?.minAgeMs ?? CRON_MIN_REFRESH_INTERVAL_MS,
    timeoutMs: options?.timeoutMs ?? CRON_REFRESH_TIMEOUT_MS,
  });
}
