import type { AiUsageTransport } from "@cubby/schemas/telemetry";
import type { GatewayProvider } from "@cubby/schemas/values/ai/models";

import { chatGptInference } from "~/server/ai/chatgpt/client";
import {
  type AiGatewayCallMetadata,
  type AiGatewayMetadata,
  aiGatewayMetadataSchema,
  aiGatewayId,
  CUBBY_AI_GATEWAY_ID,
} from "~/server/ai/gateway-metadata";
import {
  type GatewayControls,
  type GatewayFetchRoutes,
  gatewayFetchThrough,
  type GatewayResponseObservers,
} from "~/server/ai/gateway-request";
import { refusedBeforeSending } from "~/server/ai/produce-ledger";
import { getTestAiGateway, getAiGatewayEgress } from "~/server/cf-env";
import {
  recordWorkflowSend,
  assertWorkflowCurrent,
} from "~/server/workflows/runs/execution";

import {
  coordinatedGatewayRequest,
  failedGatewaySend,
  receivedGatewayResponse,
} from "./gateway-egress-client";
import { gatewayEnvironment } from "./gateway-env";

/**
 * A call's gateway labels (`feature`, `operation`, optional `entityKind`);
 * {@link gatewayFetch} adds `environment`. See `aiGatewayMetadataSchema`.
 * https://developers.cloudflare.com/ai-gateway/observability/custom-metadata/
 */
export type GatewayMetadata = AiGatewayCallMetadata;

/**
 * The gateway's own bounds on a cache TTL, in seconds: 60 s (below that it
 * won't cache at all) through 1 month (`GATEWAY_MAX_CACHE_TTL_SECONDS`).
 * https://developers.cloudflare.com/ai-gateway/configuration/caching/
 */
const GATEWAY_MIN_CACHE_TTL_SECONDS = 60;
const GATEWAY_MAX_CACHE_TTL_SECONDS = 30 * 24 * 60 * 60;

/** Per-call gateway controls; `metadata` is what the dashboard filters on. */
export interface GatewayCallOptions
  extends
    GatewayResponseObservers,
    Pick<
      GatewayFetchRoutes,
      "beforePaidRequest" | "beforePlanRequest" | "funding" | "flex"
    > {
  /** Recheck a private Run for every credit or connected plan attempt. */
  beforeIncludedRequest?: () => Promise<void>;
  metadata: GatewayMetadata;
  priority?: GatewayControls["priority"];
  collectPayload?: boolean;
  /** Suppress Cubby's own model completion payload tracing. */
  privatePayload?: boolean;
  skipCache?: boolean;
  /**
   * Cache this call's response for this many seconds (gateway bounds:
   * {@link GATEWAY_MIN_CACHE_TTL_SECONDS} to
   * {@link GATEWAY_MAX_CACHE_TTL_SECONDS}) — an out-of-range value throws
   * rather than silently clamping, since a caller asking for a week and
   * getting an hour (or a month) is a correctness bug for a deterministic
   * call, not a tolerable approximation. Ignored, like `skipCache`, when the
   * gateway isn't configured to cache this route. Mutually meaningful with
   * `skipCache`: setting both is a caller error the gateway itself doesn't
   * reject, so pick one.
   */
  cacheTtlSeconds?: number;
  requestTimeoutMs?: number;
  /**
   * Called before the request leaves with what will carry it: `chatgpt` once
   * the connected plan is selected (its failures never fall back to the
   * gateway), `gateway` otherwise.
   */
  onTransport?: (transport: GatewayTransport) => void;
}

/**
 * The one cache lifetime deterministic structured calls get: the gateway's
 * own maximum (there is no shorter "safe default" worth choosing, and no
 * purge API to shorten a mistake). The cache key is the exact request body,
 * so a prompt or model change already mints a new key on its own — there's
 * nothing a shorter TTL would protect against that the key doesn't already.
 */
export const AI_CACHE_TTL_SECONDS = GATEWAY_MAX_CACHE_TTL_SECONDS;

/**
 * `{metadata, cacheTtlSeconds: AI_CACHE_TTL_SECONDS}` for a deterministic
 * structured call, or `{metadata, skipCache: true}` when `force` — the
 * escape hatch for a caller that needs a fresh answer (e.g. a "regenerate"
 * action) despite an identical request body.
 */
export function cachedCall(args: {
  metadata: GatewayMetadata;
  force?: boolean;
}): GatewayCallOptions {
  const { metadata, force } = args;
  return force
    ? { metadata, skipCache: true }
    : { metadata, cacheTtlSeconds: AI_CACHE_TTL_SECONDS };
}

type GatewayTransport = Extract<AiUsageTransport, "gateway" | "chatgpt">;

function validatedCacheTtlSeconds(ttl: number | undefined): number | undefined {
  if (ttl === undefined) return undefined;
  if (
    !Number.isInteger(ttl) ||
    ttl < GATEWAY_MIN_CACHE_TTL_SECONDS ||
    ttl > GATEWAY_MAX_CACHE_TTL_SECONDS
  ) {
    throw new Error(
      `cacheTtlSeconds must be an integer between ${GATEWAY_MIN_CACHE_TTL_SECONDS} and ${GATEWAY_MAX_CACHE_TTL_SECONDS}, got ${ttl}`,
    );
  }
  return ttl;
}

const callMetadataSchema = aiGatewayMetadataSchema.omit({ environment: true });

/**
 * The caller's labels, validated, plus the runtime's environment. A caller
 * that passes any other key (or its own `environment`) throws here rather
 * than having it truncated or forwarded.
 */
function outboundMetadata(metadata: GatewayMetadata): AiGatewayMetadata {
  return {
    ...callMetadataSchema.parse(metadata),
    environment: gatewayEnvironment(),
  };
}

/** A pre-request admission refusal sent nothing; the Ask that waits on it re-queues. */
async function admission<T>(admit: () => Promise<T>): Promise<T> {
  try {
    return await admit();
  } catch (error) {
    throw refusedBeforeSending(error);
  }
}

/**
 * The one AI Gateway transport: a `fetch` any provider SDK can be handed.
 *
 * Every request goes through the coordinated egress Durable Object, which
 * runs Workers AI models with `AI.run` scoped to the `cubby` gateway. Credit
 * uses native passthrough with its named alias and no-wholesale control.
 * Paid OpenAI/Anthropic chat uses Unified Billing `/ai/v1` and paid OpenAI
 * embeddings `/ai/run`, both with explicit Cloudflare catalog ids. Other
 * provider protocols retain native routing.
 *
 * Every branch returns the gateway's `Response` untouched, so streaming bodies
 * pass straight through to the SDK.
 */
export function gatewayFetch(
  provider: GatewayProvider,
  opts: GatewayCallOptions,
): typeof fetch {
  const controls: GatewayControls = {
    skipCache: opts.skipCache,
    cacheTtl: validatedCacheTtlSeconds(opts.cacheTtlSeconds),
    metadata: outboundMetadata(opts.metadata),
    priority: opts.priority,
    requestTimeoutMs: opts.requestTimeoutMs,
    collectPayload: opts.collectPayload,
    privatePayload: opts.privatePayload,
  };
  return gatewayFetchThrough({
    provider,
    funding: opts.funding,
    onResponse: opts.onResponse,
    onErrorResponse: opts.onErrorResponse,
    onTransport: opts.onTransport,
    requestTimeoutMs: opts.requestTimeoutMs,
    chatGpt: (body, options) =>
      chatGptInference(body, {
        ...options,
        beforeSend: () =>
          admission(async () => recordWorkflowSend({ provider })),
      }).then((response) => response && receivedGatewayResponse(response)),
    flex: opts.flex,
    beforePaidRequest: (request) =>
      admission(async () => {
        await assertWorkflowCurrent();
        await opts.beforePaidRequest?.(request);
      }),
    beforePlanRequest: (request) =>
      admission(async () => {
        await assertWorkflowCurrent();
        await opts.beforeIncludedRequest?.();
        return (await opts.beforePlanRequest?.(request)) ?? null;
      }),
    // Credits have no budget, but a workflow that lost its Job still must not
    // transmit on them.
    beforeCreditRequest: () =>
      admission(async () => {
        await assertWorkflowCurrent();
        await opts.beforeIncludedRequest?.();
      }),
    testPeer: () => {
      const testGateway = getTestAiGateway();
      if (!testGateway) return undefined;
      // Only the wire fields cross the test service binding: a provider SDK's
      // init carries extra properties (and its own AbortSignal) that a
      // binding cannot clone.
      return async (request) => {
        await admission(async () => recordWorkflowSend({ provider }));
        request.signal?.throwIfAborted();
        request.headers.set(
          "cf-aig-metadata",
          JSON.stringify(controls.metadata),
        );
        return testGateway
          .fetch(`https://ai-gateway.test/${provider}/${request.endpoint}`, {
            method: request.init?.method ?? "POST",
            headers: request.headers,
            body: request.init?.body,
          })
          .then(receivedGatewayResponse, failedGatewaySend);
      };
    },
    // Every runtime binds the egress object; it owns admission and holds.
    gateway: async (request) => {
      const egress = getAiGatewayEgress(
        aiGatewayId(controls.metadata.environment),
      );
      if (!egress)
        throw new Error("AI Gateway requires the AI_GATEWAY_EGRESS binding");
      await admission(async () =>
        recordWorkflowSend({
          provider,
        }),
      );
      return coordinatedGatewayRequest(
        egress,
        provider,
        request,
        controls,
      ).then(receivedGatewayResponse, failedGatewaySend);
    },
  });
}

/**
 * Whether {@link gatewayFetch} can reach the gateway at all: a test peer or
 * the egress binding every Worker runtime has. Callers that degrade instead
 * of failing (semantic search hides itself when embeddings are unavailable)
 * ask here rather than re-deriving the rule.
 */
export function gatewayConfigured(): boolean {
  return (
    getTestAiGateway() !== undefined ||
    getAiGatewayEgress(CUBBY_AI_GATEWAY_ID) !== undefined
  );
}
