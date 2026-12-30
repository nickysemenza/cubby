/**
 * The one sender for native decision and extraction calls (Workers AI, OpenAI
 * Decisions and Gemini Decisions): one fixed gateway route, throttle retries
 * inside a whole-call deadline, and one usage row. Callers supply the exchange
 * that carries their body and the decoder that reads the response.
 */
import type { AiUsageTransport } from "@cubby/schemas/telemetry";
import {
  getDecisionModelConfig,
  providerFor,
  type SupportedDecisionModel,
} from "@cubby/schemas/values/ai/models";
import { getErrorMessage } from "@cubby/schemas/values/error-utils";
import { Effect } from "effect";

import type { UnparsedError } from "~/lib/error-utils";
import {
  cachedCall,
  gatewayFetch,
  type GatewayMetadata,
} from "~/server/ai/gateway";
import { wrapAiGatewayError } from "~/server/ai/gateway-error";
import {
  LOCAL_FUNDING_REFUSAL_HEADER,
  type GatewayResponseInfo,
} from "~/server/ai/gateway-request";
import { MIB } from "~/server/ai/policy/decision-choice";
import type { ApplicationCacheStatus } from "~/server/ai/response-cache";
import {
  type AiRunContext,
  type FeatureUsageOutcome,
  recordFeatureUsage,
} from "~/server/ai/usage";
import { call, runEffect, Thrown } from "~/server/lib/effect-runtime";
import type { SpanAttr } from "~/server/observability/span";

import { decisionRetryDelay } from "./decision-retry";
import {
  gatewayProviderStop,
  nativeInferenceFunding,
  waitsForCapacity,
} from "./gateway-egress-client";
import { DECISION_DEADLINE_MS } from "./policy/decision-deadline";

const WORKERS_AI_MAX_BODY_BYTES = 13 * MIB;

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Refuse a media request Workers AI would reject for its size. */
export function assertWorkersAiBodyFits(label: string, body: object): void {
  if (
    new TextEncoder().encode(JSON.stringify(body)).byteLength >
    WORKERS_AI_MAX_BODY_BYTES
  )
    throw new Error(`${label} request body exceeds 13 MiB.`);
}

/** Workers AI answers bare, in a `result` envelope, or in a completed run. */
export function unwrapWorkersAiPayload(raw: unknown): unknown {
  if (!isRecord(raw)) return raw;
  const payload = isRecord(raw.result) ? raw.result : raw;
  return payload.state === "Completed" && isRecord(payload.result)
    ? payload.result
    : payload;
}

/** One attempt: it sends through `send`, whose failures the sender handles. */
export type NativeExchange<Result> = (
  send: typeof fetch,
  signal: AbortSignal,
) => Promise<Result>;

export const postJson =
  (url: string, body: string): NativeExchange<Response> =>
  (send, signal) =>
    send(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body,
      signal,
    });

/** A test's stand-in for the gateway; its body is decoded like a real one. */
export type NativeInferencePort = (signal?: AbortSignal) => Promise<{
  body: unknown;
  transport?: AiUsageTransport;
  gateway?: GatewayResponseInfo;
}>;

export async function sendNativeInference<Result, Answer>(args: {
  /** Names the caller in error messages. */
  label: string;
  span: { name: string; attributes: Record<string, SpanAttr> };
  feature: {
    feature: string;
    model: SupportedDecisionModel;
    tier: string;
    cache: boolean;
    collectPayload?: boolean;
  };
  ctx: AiRunContext;
  applicationCacheStatus: ApplicationCacheStatus;
  exchange: NativeExchange<Result>;
  /** Read a successful response, or throw. `rawBody` is what the gateway sent. */
  decode: (
    result: Result,
    rawBody: string,
  ) => {
    answer: Answer;
    usage: Pick<
      FeatureUsageOutcome,
      | "inputTokens"
      | "outputTokens"
      | "cacheReadTokens"
      | "cacheWriteTokens"
      | "standardCost"
      | "chargedCost"
      | "costEvidence"
    >;
  };
  port?: NativeInferencePort;
}): Promise<Answer> {
  const { label, feature, ctx, port } = args;
  const startedAt = performance.now();
  const { gatewayProvider } = getDecisionModelConfig(feature.model);
  const provider = providerFor(feature.model);
  const metadata: GatewayMetadata = {
    feature: feature.feature,
    operation: ctx.operation,
  };
  if (ctx.entity) metadata.entityKind = ctx.entity.entityKind;
  let transport: AiUsageTransport = "unknown";
  // The last attempt's response; a throttled retry replaces the earlier one.
  let gateway: GatewayResponseInfo | undefined;
  // Native Decisions endpoints require API keys. Never send a plan token.
  const funding = nativeInferenceFunding(gatewayProvider, ctx.funding);
  const usageCtx = funding ? { ...ctx, funding } : ctx;
  const routedFetch: typeof fetch = port
    ? async (_input, init) => {
        const answered = await port(init?.signal ?? undefined);
        transport = answered.transport ?? "gateway";
        gateway = answered.gateway;
        return Response.json(answered.body);
      }
    : gatewayFetch(gatewayProvider, {
        funding,
        beforeRequest: ctx.beforeRequest,
        collectPayload: feature.collectPayload,
        ...(feature.cache
          ? cachedCall({ metadata, force: ctx.force })
          : { metadata, skipCache: true }),
        onTransport: (selected) => {
          transport = selected;
        },
        onResponse: (info) => {
          gateway = info;
        },
      });

  // What the attempt's own send saw. An SDK exchange collapses an HTTP or
  // admission failure into its result, so the original is kept here.
  let seen: {
    failure?: { error: UnparsedError };
    refusal?: Response;
    rawBody?: string;
  } = {};
  const send: typeof fetch = async (input, init) => {
    seen = {};
    let response: Response;
    try {
      response = await routedFetch(input, init);
    } catch (error: UnparsedError) {
      seen.failure = { error };
      throw error;
    }
    seen.rawBody = await response.text().catch(() => "");
    if (!response.ok) seen.refusal = response;
    return new Response(seen.rawBody, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
  };

  let attempt = 0;
  /** One usage row per request, unless admission made it wait before any send. */
  const recordUsage = (
    outcome: Pick<FeatureUsageOutcome, "status"> & Partial<FeatureUsageOutcome>,
  ) =>
    call(() =>
      recordFeatureUsage(feature, usageCtx, {
        inputTokens: null,
        outputTokens: null,
        ...outcome,
        transport,
        durationMs: Math.max(0, Math.round(performance.now() - startedAt)),
        applicationCacheStatus: args.applicationCacheStatus,
        attempt,
        gatewayLogId: gateway?.gatewayLogId,
        gatewayCacheStatus: gateway?.gatewayCacheStatus,
      }),
    );
  const annotate = Effect.suspend(() =>
    Effect.annotateCurrentSpan({ attempt, transport }),
  );
  const refused = (error: UnparsedError) => Effect.fail(new Thrown(error));
  return runEffect(
    Effect.gen(function* () {
      for (;;) {
        attempt += 1;
        seen = {};
        const result = yield* Effect.tryPromise({
          try: (signal) => args.exchange(send, signal),
          catch: (error) => new Thrown(error),
        });
        const { failure, refusal, rawBody = "" } = seen;
        if (failure) return yield* refused(failure.error);
        if (!refusal) return yield* call(() => args.decode(result, rawBody));
        const stopped = gatewayProviderStop(refusal.status, rawBody);
        if (stopped) return yield* refused(stopped);
        const elapsedMs = performance.now() - startedAt;
        const delayMs = decisionRetryDelay(refusal, attempt, elapsedMs);
        if (delayMs === null)
          return yield* refused(
            Object.assign(
              new Error(
                `${label} request failed (${refusal.status}): ${rawBody}`,
              ),
              { status: refusal.status },
            ),
          );
        yield* Effect.sleep(delayMs);
      }
    }).pipe(
      Effect.timeoutOrElse({
        duration: DECISION_DEADLINE_MS,
        orElse: () =>
          refused(
            new Error(`${label} request exceeded its 30-second deadline.`),
          ),
      }),
      Effect.catch(({ thrown }) => {
        const failure = wrapAiGatewayError(thrown, {
          model: feature.model,
          provider,
          route: provider === "typesafe" ? "typesafe-byok" : gatewayProvider,
          feature: feature.feature,
          operation: ctx.operation,
          gatewayLogId: gateway?.gatewayLogId,
        });
        const localRefusal =
          seen.refusal?.headers.get(LOCAL_FUNDING_REFUSAL_HEADER) === "1";
        const unsent = (waitsForCapacity(thrown) && !gateway) || localRefusal;
        return (
          unsent
            ? Effect.void
            : recordUsage({
                status: "failed",
                httpStatus: seen.refusal?.status,
                failure:
                  feature.collectPayload === false
                    ? seen.refusal
                      ? `HTTP ${seen.refusal.status}`
                      : undefined
                    : seen.refusal
                      ? `HTTP ${seen.refusal.status} ${seen.refusal.statusText}: ${seen.rawBody ?? ""}`.slice(
                          0,
                          800,
                        )
                      : getErrorMessage(thrown).slice(0, 800),
              })
        ).pipe(Effect.andThen(annotate), Effect.andThen(refused(failure)));
      }),
      Effect.tap(({ usage }) =>
        recordUsage({ status: "succeeded", ...usage }).pipe(
          Effect.andThen(annotate),
        ),
      ),
      Effect.map(({ answer }) => answer),
      Effect.withSpan(args.span.name, {
        attributes: {
          feature: feature.feature,
          model: feature.model,
          ...args.span.attributes,
        },
      }),
    ),
  );
}
