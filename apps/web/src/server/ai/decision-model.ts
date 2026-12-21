/**
 * The decision-tier runner: closed-set questions placed with Jev (text),
 * Clef (images), Clairic / Clairic Flash (enum extraction), OpenAI Decisions
 * or Gemini Decisions through shared egress. The chat-tier counterpart is
 * `run-feature.ts`.
 */
import { AsyncLocalStorage } from "node:async_hooks";

import { type Confidence, decisionConfidence } from "@cubby/schemas/ai";
import type { AiUsageTransport } from "@cubby/schemas/telemetry";
import {
  getDecisionModelConfig,
  isExtractionModel,
  providerFor,
  DECISION_MODEL,
  VISION_DECISION_MODEL,
  type SupportedDecisionModel,
  type SupportedExtractionModel,
  type DecisionGatewayProvider,
} from "@cubby/schemas/values/ai/models";
import {
  createModels,
  type ClassifierChoiceAnswer,
  type ClassifierContext,
  type ClassifierResult,
  type ImageContent,
} from "@earendil-works/pi-ai";
import { Effect } from "effect";
import { z } from "zod";

import type { UnparsedError } from "~/lib/error-utils";
import { retryAfterMs } from "~/lib/retry";
import { withDirectAnswer } from "~/server/ai/direct-answer";
import {
  cachedCall,
  type GatewayMetadata,
  gatewayFetch,
} from "~/server/ai/gateway";
import { wrapAiGatewayError } from "~/server/ai/gateway-error";
import {
  gatewayBaseURL,
  type GatewayResponseInfo,
} from "~/server/ai/gateway-request";
import {
  cubbyPiClassifierProviders,
  piTokenUsage,
} from "~/server/ai/pi-providers";
import {
  buildChoiceInput,
  type DecisionChoiceInput,
  type DecisionChoicePrompt,
  type DecisionImage,
  MIB,
  NONE_KEY,
} from "~/server/ai/policy/decision-choice";
import type { AiDecisionFeature } from "~/server/ai/policy/features";
import { insideProduce } from "~/server/ai/produce-ledger";
import {
  AiResponseCacheBatch,
  type ApplicationCacheStatus,
  withAiResponseCache,
} from "~/server/ai/response-cache";
import {
  type AiRunContext,
  recordApplicationCacheHit,
  askUsage,
  recordFeatureUsage,
} from "~/server/ai/usage";
import { call, runEffect, Thrown, traced } from "~/server/lib/effect-runtime";

import { buildClairicRequest, runClairicExtraction } from "./clairic-model";
import { aiWorkDeferral, withCooperativeAiWork } from "./cooperative-work";
import {
  DECISION_CONTEXT_BYTE_LIMIT,
  type BatchedChoiceResponse,
  DecisionRequestBatch,
  decisionInputFitsContext as inputFitsContext,
  type DecisionQuestionsInput,
  type DecisionQuestionsResponse,
} from "./decision-request-batch";
import { settleDecisionWork } from "./decision-work-batch";
import { captureAiInput, preparingAiInputs } from "./evaluation-inputs";
import {
  gatewayProviderStop,
  nativeInferenceFunding,
  isGatewayAdmissionWait,
} from "./gateway-egress-client";
import { modelAskSpecFor } from "./model-ask-spec";
import { retainModelMedia } from "./model-media";
import { DECISION_DEADLINE_MS } from "./policy/decision-deadline";

const DECISION_MAX_CHOICES = 255;
/** One slot is reserved for `none`. */
export const DECISION_MAX_CANDIDATES = DECISION_MAX_CHOICES - 1;
const DECISION_MAX_ATTEMPTS = 3;

function retryDelay(
  response: Response,
  attempt: number,
  elapsedMs: number,
): number | null {
  if (response.status !== 429 || attempt >= DECISION_MAX_ATTEMPTS) return null;
  // Spread a throttled table's retries out instead of replaying its burst.
  const backoff = 500 * 2 ** (attempt - 1) * (1 + Math.random());
  const delayMs = Math.max(
    backoff,
    retryAfterMs(response.headers.get("retry-after")) ?? 0,
  );
  return elapsedMs + delayMs < DECISION_DEADLINE_MS ? delayMs : null;
}

export interface DecisionChoiceResponse {
  answers: { selection: ClassifierChoiceAnswer };
  usage?: {
    input_tokens?: number;
    output_tokens?: number;
  };
}

export interface DecisionChoiceResult {
  selectedIndex: number | null;
  confidence: Confidence;
  /**
   * The decision model's calibrated probability for the selected choice,
   * before bucketing. Null when the model supplies no calibrated choice
   * distribution (e.g. Workers AI Clairic enum extraction), so downstream
   * automation refuses to auto-apply it.
   */
  probability: number | null;
  /**
   * Every candidate's calibrated probability, desc by probability, `none`
   * excluded — the winner is `ranked[0]` (barring a probability tie). A
   * caller wanting runners-up filters out `selectedIndex` itself.
   */
  ranked: { index: number; probability: number }[];
}

type NativeDecisionModel = Exclude<
  SupportedDecisionModel,
  SupportedExtractionModel
>;
type NativeDecisionFeature = Omit<AiDecisionFeature, "model"> & {
  model: NativeDecisionModel;
};

/**
 * The one seam tests fake: the model answer for an input, not the transport.
 * Production always runs the real transport, so a model failure throws instead
 * of answering from another model.
 */
export type DecisionPort = (
  input: DecisionChoiceInput,
) => Promise<DecisionChoiceResponse>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const isUnitInterval = (value: number) =>
  Number.isFinite(value) && value >= 0 && value <= 1;

const workersAiRunPayloadSchema = z.object({
  model: z.string(),
  input: z.record(z.string(), z.unknown()),
});

function decisionImagesToImageContent(
  images: DecisionQuestionsInput["images"],
): ImageContent[] | undefined {
  if (!images?.length) return undefined;
  return images.map((image) => {
    if (typeof image === "string") {
      const match = /^data:(image\/(?:png|jpeg|webp));base64,(.*)$/i.exec(
        image,
      );
      if (!match)
        throw new Error(
          "Clef images require embedded PNG, JPEG, or WebP data URLs.",
        );
      return {
        type: "image",
        mimeType: match[1]!.toLowerCase(),
        data: match[2]!,
      };
    }
    return {
      type: "image",
      mimeType: image.content_type,
      data: image.base64,
    };
  });
}

/**
 * Rewrite pi-ai's `POST .../run` (`{ model, input }`) to Cubby's native
 * `POST .../run/${model}` payload so AI Gateway cache keys and Jev BYOK
 * headers (`cf-aig-no-wholesale`) stay byte-identical.
 */
function rewriteWorkersAiRequest(
  expectedModel: string,
  selector: string | undefined,
  body: BodyInit | null | undefined,
  rawImages: DecisionQuestionsInput["images"],
  imagesFirst: boolean,
): string {
  const parsed = workersAiRunPayloadSchema.parse(JSON.parse(String(body)));
  if (parsed.model !== expectedModel) {
    throw new Error(
      `Unexpected Workers AI classifier model: expected ${expectedModel}, got ${parsed.model}`,
    );
  }
  const { state: wrappedState, images: wireImages, ...rest } = parsed.input;
  const state =
    isRecord(wrappedState) && typeof wrappedState.state === "string"
      ? wrappedState.state
      : wrappedState;
  const images =
    wireImages !== undefined ? (rawImages ?? wireImages) : undefined;
  const rewritten = imagesFirst
    ? {
        ...(images !== undefined ? { images } : {}),
        state,
        ...rest,
        ...(selector ? { model: selector } : {}),
      }
    : {
        state,
        ...(images !== undefined ? { images } : {}),
        ...rest,
        ...(selector ? { model: selector } : {}),
      };
  return JSON.stringify(rewritten);
}

/**
 * pi-ai's `cloudflare-workers-ai-system-one` expects Cloudflare's REST
 * `{ result: ... }` envelope. Direct `AI.run(..., { returnRawResponse: true })`
 * responses omit that outer wrapper (`{ answers, usage }` or
 * `{ state: "Completed", result }`), so normalize them for pi-ai.
 */
function normalizeWorkersAiResponseBody(rawBody: string): string {
  let decoded: unknown;
  try {
    decoded = JSON.parse(rawBody);
  } catch {
    // SILENT: let pi-ai reject non-JSON bodies with its parse error.
    return rawBody;
  }
  if (!isRecord(decoded)) return rawBody;
  if ("success" in decoded) return rawBody;
  if ("result" in decoded && !("state" in decoded)) return rawBody;
  return JSON.stringify({ result: decoded });
}

const PG_INT32_MAX = 2_147_483_647;

function isPgNonNegativeInt(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isInteger(value) &&
    value >= 0 &&
    value <= PG_INT32_MAX
  );
}

/**
 * Unwrap raw Workers AI / OpenAI Decisions payload and reject extra answer keys
 * or non-integer / out-of-range token counts before pi-ai drops unknown keys or
 * coerces omitted/fractional numbers. Returns the raw optional token totals so
 * omitted counts stay `undefined` (recorded as `null`) rather than `0`.
 */
function validateRawDecisionPayload(
  route: DecisionGatewayProvider,
  rawBody: string,
  questionKeys: readonly string[],
  bodySuffix: string,
): DecisionQuestionsResponse["usage"] {
  const invalid = () =>
    new Error(
      `Decision model returned an invalid choice response. Unexpected question set or answer.${bodySuffix}`,
    );
  let decoded: unknown;
  try {
    decoded = JSON.parse(rawBody);
  } catch {
    throw invalid();
  }
  if (!isRecord(decoded)) throw invalid();
  let payload: Record<string, unknown> = decoded;
  if (route !== "openai") {
    if ("result" in payload && isRecord(payload.result)) {
      payload = payload.result;
    }
    if (
      payload.state === "Completed" &&
      "result" in payload &&
      isRecord(payload.result)
    ) {
      payload = payload.result;
    }
    const rawAnswers = payload.answers;
    if (!isRecord(rawAnswers)) throw invalid();
    const rawKeys = Object.keys(rawAnswers);
    if (
      rawKeys.length !== questionKeys.length ||
      questionKeys.some((key) => !Object.hasOwn(rawAnswers, key))
    ) {
      throw invalid();
    }
  } else {
    const rawAnswers = payload.answers;
    if (!Array.isArray(rawAnswers)) throw invalid();
    const names = new Set<string>();
    for (const entry of rawAnswers) {
      if (!isRecord(entry) || typeof entry.name !== "string") throw invalid();
      names.add(entry.name);
    }
    if (
      rawAnswers.length !== questionKeys.length ||
      names.size !== questionKeys.length ||
      questionKeys.some((key) => !names.has(key))
    ) {
      throw invalid();
    }
  }
  const rawUsage = payload.usage;
  if (rawUsage === undefined) return undefined;
  if (!isRecord(rawUsage)) throw invalid();
  const inputTokens =
    route === "google-ai-studio"
      ? rawUsage.total_input_tokens
      : rawUsage.input_tokens;
  const outputTokens =
    route === "google-ai-studio"
      ? rawUsage.total_output_tokens
      : rawUsage.output_tokens;
  if (inputTokens !== undefined && !isPgNonNegativeInt(inputTokens))
    throw invalid();
  if (outputTokens !== undefined && !isPgNonNegativeInt(outputTokens))
    throw invalid();
  const details = rawUsage.input_tokens_details;
  if (details !== undefined) {
    if (!isRecord(details)) throw invalid();
    if (
      details.cached_tokens !== undefined &&
      !isPgNonNegativeInt(details.cached_tokens)
    ) {
      throw invalid();
    }
    if (
      details.cache_write_tokens !== undefined &&
      !isPgNonNegativeInt(details.cache_write_tokens)
    ) {
      throw invalid();
    }
  }
  return {
    ...(inputTokens !== undefined ? { input_tokens: inputTokens } : {}),
    ...(outputTokens !== undefined ? { output_tokens: outputTokens } : {}),
  };
}

/** Validate pi-ai's parsed classifier answers against Cubby's choice bounds. */
function readClassifierResult(
  route: DecisionGatewayProvider,
  result: ClassifierResult,
  questionKeys: readonly string[],
  rawBody: string | undefined,
): DecisionQuestionsResponse {
  const bodySuffix = rawBody ? ` Body: ${rawBody}` : "";
  if (result.stopReason !== "stop") {
    const detail = result.errorMessage ?? `stopReason=${result.stopReason}`;
    throw new Error(
      `Decision model returned an invalid choice response. Unexpected question set or answer. ${detail}${bodySuffix}`,
    );
  }
  const rawUsage =
    rawBody !== undefined
      ? validateRawDecisionPayload(route, rawBody, questionKeys, bodySuffix)
      : undefined;
  if (
    result.usage &&
    !(
      isPgNonNegativeInt(result.usage.input) &&
      isPgNonNegativeInt(result.usage.output) &&
      isPgNonNegativeInt(result.usage.cacheRead) &&
      isPgNonNegativeInt(result.usage.cacheWrite)
    )
  ) {
    throw new Error(
      `Decision model returned an invalid choice response. Unexpected question set or answer.${bodySuffix}`,
    );
  }
  const answers: DecisionQuestionsResponse["answers"] = {};
  for (const key of questionKeys) {
    const answer = result.answers[key];
    if (
      answer?.type !== "choice" ||
      !isUnitInterval(answer.confidence) ||
      Object.values(answer.probabilities).some((p) => !isUnitInterval(p))
    ) {
      throw new Error(
        `Decision model returned an invalid choice response. Unexpected question set or answer.${bodySuffix}`,
      );
    }
    answers[key] = answer;
  }
  if (Object.keys(result.answers).length !== questionKeys.length) {
    throw new Error(
      `Decision model returned an invalid choice response. Unexpected question set or answer.${bodySuffix}`,
    );
  }
  return {
    answers,
    usage:
      rawBody !== undefined
        ? rawUsage
        : result.usage
          ? {
              input_tokens:
                result.usage.input +
                result.usage.cacheRead +
                result.usage.cacheWrite,
              output_tokens: result.usage.output,
            }
          : undefined,
  };
}

function requestDecision(
  input: DecisionQuestionsInput,
  ctx: AiRunContext,
  feature: NativeDecisionFeature,
  applicationCacheStatus: ApplicationCacheStatus,
): Promise<DecisionQuestionsResponse> {
  const startedAt = performance.now();
  const questionKeys = Object.keys(input.questions);
  const images = decisionImagesToImageContent(input.images);
  const context: ClassifierContext = {
    state: { state: input.state },
    ...(images ? { images } : {}),
    questions: input.questions,
  };
  const rawImages = input.images;
  const imagesFirst = Object.keys(input)[0] === "images";
  // Suspended async frames retain their parameters even after the last use.
  // Keep combined evidence out of that frame; only the classifier request must survive.
  return sendDecisionRequest(
    { context, rawImages, imagesFirst, questionKeys, startedAt },
    ctx,
    feature,
    applicationCacheStatus,
  );
}

const geminiAnswers = z.object({
  answers: z.record(
    z.string(),
    z.object({
      type: z.literal("choice"),
      choice: z.string(),
      confidence: z.number(),
      probabilities: z.record(z.string(), z.number()),
    }),
  ),
});

/** pi-ai has no Gemini Decisions adapter. Keep the gateway, retries, token
 * accounting and validation shared with the other classifiers. */
async function classifyGemini(
  model: NativeDecisionModel,
  context: ClassifierContext,
  send: typeof fetch,
  signal: AbortSignal,
): Promise<ClassifierResult> {
  if (context.images?.length)
    throw new Error("Gemini Decisions expects text evidence.");
  const response = await send(
    `${gatewayBaseURL("google-ai-studio")}/v1beta/decisions`,
    {
      method: "POST",
      signal,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model,
        input: context.state.state,
        questions: context.questions,
      }),
    },
  );
  // The shared retry loop handles non-2xx responses and their original bodies.
  return {
    api: "gemini-decisions",
    provider: "google-ai-studio",
    model,
    answers: response.ok
      ? geminiAnswers.parse(await response.json()).answers
      : {},
    stopReason: response.ok ? "stop" : "error",
    timestamp: Date.now(),
  };
}

async function sendDecisionRequest(
  request: {
    context: ClassifierContext;
    rawImages?: DecisionQuestionsInput["images"];
    imagesFirst: boolean;
    questionKeys: readonly string[];
    startedAt: number;
  },
  ctx: AiRunContext,
  feature: NativeDecisionFeature,
  applicationCacheStatus: ApplicationCacheStatus,
): Promise<DecisionQuestionsResponse> {
  const { context, rawImages, imagesFirst, questionKeys, startedAt } = request;
  const config = getDecisionModelConfig(feature.model);
  const metadata: GatewayMetadata = {
    feature: feature.feature,
    operation: ctx.operation,
  };
  if (ctx.entity) metadata.entityKind = ctx.entity.entityKind;
  let transport: AiUsageTransport = "unknown";
  // The last attempt's response; a throttled retry replaces the earlier one.
  let gateway: GatewayResponseInfo | undefined;
  // Native Decisions endpoints require API keys. Never send a plan token.
  const funding = nativeInferenceFunding(config.gatewayProvider, ctx.funding);
  const routedFetch = gatewayFetch(config.gatewayProvider, {
    ...(funding ? { funding } : {}),
    beforePaidRequest: ctx.beforePaidRequest,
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

  // Captured inside the fetch shim before pi-ai collapses HTTP or admission
  // failures into `stopReason: "error"`.
  const attemptState: {
    failedFetch?: { error: UnparsedError };
    httpFailure?: { response: Response; body: string };
    lastResponseBody?: string;
  } = {};
  const resetAttemptState = () => {
    attemptState.failedFetch = undefined;
    attemptState.httpFailure = undefined;
    attemptState.lastResponseBody = undefined;
  };

  const fetchFor = (route: DecisionGatewayProvider): typeof fetch => {
    return async (input, init) => {
      resetAttemptState();
      let targetInput: RequestInfo | URL = input;
      let targetInit: RequestInit | undefined = init;
      if (route === "workers-ai") {
        targetInput = `${gatewayBaseURL("workers-ai")}/run/${feature.model}`;
        targetInit = {
          ...init,
          body: rewriteWorkersAiRequest(
            feature.model,
            config.selector,
            init?.body,
            rawImages,
            imagesFirst,
          ),
        };
      }
      let response: Response;
      try {
        response = await routedFetch(targetInput, targetInit);
      } catch (error: UnparsedError) {
        attemptState.failedFetch = { error };
        throw error;
      }
      const rawBody = await response.text().catch(() => "");
      if (!response.ok) {
        attemptState.httpFailure = { response, body: rawBody };
        return new Response(rawBody, {
          status: response.status,
          statusText: response.statusText,
          headers: response.headers,
        });
      }
      attemptState.lastResponseBody = rawBody;
      const bodyForPi =
        route === "workers-ai"
          ? normalizeWorkersAiResponseBody(rawBody)
          : rawBody;
      return new Response(bodyForPi, {
        status: response.status,
        statusText: response.statusText,
        headers: response.headers,
      });
    };
  };
  const models = createModels();
  for (const provider of cubbyPiClassifierProviders(fetchFor)) {
    models.setProvider(provider);
  }
  const piModelId = config.piModelId ?? feature.model;
  const resolved = models.getModelOfType(
    "classifier",
    config.gatewayProvider,
    piModelId,
  );
  if (!resolved && config.gatewayProvider !== "google-ai-studio") {
    throw new Error(
      `pi-ai does not declare classifier ${config.gatewayProvider}/${piModelId}`,
    );
  }

  let attempt = 0;
  let lastResult: ClassifierResult | undefined;
  /** One usage row per request, unless admission made it wait before any send. */
  const recordUsage = (parsed?: DecisionQuestionsResponse, waited = false) =>
    call(async () => {
      if (!waited || gateway) {
        // Keep Workers AI (Jev/Clef) on Cubby's live pricing snapshot path;
        // only OpenAI Decisions uses pi-ai's SDK catalog rates.
        const piUsage =
          config.gatewayProvider === "openai" && parsed && lastResult
            ? piTokenUsage(lastResult)
            : undefined;
        const usage = piUsage
          ? {
              ...piUsage,
              ...(piUsage.costEvidence
                ? {
                    costEvidence: {
                      ...piUsage.costEvidence,
                      billingReason: "subscriber_credit" as const,
                    },
                  }
                : {}),
            }
          : {
              inputTokens: parsed?.usage?.input_tokens ?? null,
              outputTokens: parsed?.usage?.output_tokens ?? null,
            };
        const usageCtx = funding ? { ...ctx, funding } : ctx;
        await recordFeatureUsage(feature, usageCtx, {
          transport,
          ...usage,
          durationMs: Math.max(0, Math.round(performance.now() - startedAt)),
          applicationCacheStatus,
          attempt,
          status: parsed ? "succeeded" : "failed",
          gatewayLogId: gateway?.gatewayLogId,
          gatewayCacheStatus: gateway?.gatewayCacheStatus,
        });
      }
    }).pipe(Effect.andThen(Effect.annotateCurrentSpan({ attempt, transport })));
  const refused = (error: UnparsedError) => Effect.fail(new Thrown(error));
  return runEffect(
    Effect.gen(function* () {
      for (;;) {
        attempt += 1;
        resetAttemptState();
        lastResult = undefined;
        const result = yield* Effect.tryPromise({
          try: (signal) =>
            resolved
              ? models.classify(resolved, context, { maxRetries: 0, signal })
              : classifyGemini(
                  feature.model,
                  context,
                  fetchFor("google-ai-studio"),
                  signal,
                ),
          catch: (error) => new Thrown(error),
        });
        lastResult = result;
        if (attemptState.failedFetch)
          return yield* refused(attemptState.failedFetch.error);
        if (attemptState.httpFailure) {
          const { response, body } = attemptState.httpFailure;
          const stopped = gatewayProviderStop(response.status, body);
          if (stopped) return yield* refused(stopped);
          const elapsedMs = performance.now() - startedAt;
          const delayMs = retryDelay(response, attempt, elapsedMs);
          if (delayMs === null)
            return yield* refused(
              Object.assign(
                new Error(
                  `Decision request failed (${response.status}): ${body}`,
                ),
                { status: response.status },
              ),
            );
          yield* Effect.sleep(delayMs);
          continue;
        }
        return yield* call(() =>
          readClassifierResult(
            config.gatewayProvider,
            result,
            questionKeys,
            attemptState.lastResponseBody,
          ),
        );
      }
    }).pipe(
      Effect.timeoutOrElse({
        duration: DECISION_DEADLINE_MS,
        orElse: () =>
          refused(
            new Error("Decision request exceeded its 30-second deadline."),
          ),
      }),
      Effect.catch(({ thrown }) => {
        const failure = wrapAiGatewayError(thrown, {
          model: feature.model,
          provider: providerFor(feature.model),
          route:
            providerFor(feature.model) === "typesafe"
              ? "typesafe-byok"
              : config.gatewayProvider,
          feature: feature.feature,
          operation: ctx.operation,
          gatewayLogId: gateway?.gatewayLogId,
        });
        return recordUsage(
          undefined,
          isGatewayAdmissionWait(thrown) || aiWorkDeferral(thrown) !== null,
        ).pipe(Effect.andThen(refused(failure)));
      }),
      Effect.tap((parsed) => recordUsage(parsed)),
      Effect.withSpan("ai.decision.request", {
        attributes: {
          feature: feature.feature,
          model: feature.model,
          questions: questionKeys.length,
        },
      }),
    ),
  );
}

/**
 * The model answered twice with something the offered roster does not allow.
 * No choice is stored; the message keeps both raw answers, which the Ask
 * records as its last error. An empty roster is refused before any call and is
 * never this error.
 */
export class DecisionChoiceViolationError extends Error {
  override name = "DecisionChoiceViolationError";
}

/** The answer's pick over the offered roster, or why the roster refuses it. */
function readChoice(
  response: DecisionQuestionsResponse,
  input: DecisionChoiceInput,
):
  | { violation: string }
  | (Omit<DecisionChoiceResult, "confidence" | "probability"> & {
      probability: number;
    }) {
  const answer = response.answers.selection;
  if (!answer) return { violation: "omitted the selection question" };
  const offered = new Set(Object.keys(input.questions.selection.criteria));
  const keys = Object.keys(answer.probabilities);
  if (!offered.has(answer.choice))
    return { violation: "selected a choice that was not offered" };
  if (keys.length !== offered.size || keys.some((key) => !offered.has(key)))
    return { violation: "returned an unexpected probability key set" };
  const total = keys.reduce((sum, key) => sum + answer.probabilities[key]!, 0);
  if (Math.abs(total - 1) > 0.02)
    return { violation: "returned probabilities that do not normalize" };
  return {
    selectedIndex:
      answer.choice === NONE_KEY ? null : Number(answer.choice.slice(1)),
    probability: answer.probabilities[answer.choice]!,
    ranked: keys
      .filter((key) => key !== NONE_KEY)
      .map((key) => ({
        index: Number(key.slice(1)),
        probability: answer.probabilities[key]!,
      }))
      .sort((a, b) => b.probability - a.probability),
  };
}

/** Decide overflow before requesting the decision model, using the same envelope as the transport. */
export function decisionChoiceFitsContext(args: DecisionChoicePrompt): boolean {
  return (
    args.choices.length <= DECISION_MAX_CANDIDATES &&
    inputFitsContext(buildChoiceInput(args))
  );
}

/**
 * One closed-set choice: the decision model picks over `c0…cn` (plus `none` unless the
 * vocabulary is exhaustive), and the winner's index maps back to the
 * caller's roster. An oversized roster or input throws rather than being
 * silently truncated here; `runAiSelection` routes choices exceeding either
 * the candidate count or serialized byte budget to its overflow feature.
 */
export async function runDecisionChoice(
  args: DecisionChoiceArgs,
): Promise<DecisionChoiceResult> {
  const ask = decisionWork.getStore();
  return ask && !preparingAiInputs()
    ? ask(args)
    : runDecisionChoiceInternal(args);
}

const decisionWork = new AsyncLocalStorage<
  (args: DecisionChoiceArgs) => Promise<DecisionChoiceResult>
>();

/** Share decision/cache waves while bounding each item's preparation and publication. */
export function settleDecisionWorkItems<T, V>(
  items: readonly T[],
  work: (item: T) => Promise<V>,
  concurrency = 4,
) {
  // Nested pair evaluations must join the owning page's wave; opening another
  // batch here dispatches one request per source despite shared usage groups.
  if (decisionWork.getStore()) return Promise.allSettled(items.map(work));
  // A question runs in the context it was asked in, so the span opens before
  // any item runs: that context carries it, and the waves nest under it.
  return traced("ai.decisions", { items: items.length }, () =>
    settleDecisionWork<
      T,
      {
        args: DecisionChoiceArgs;
        run: ReturnType<typeof AsyncLocalStorage.snapshot>;
      },
      DecisionChoiceResult,
      V
    >(
      items,
      (item, ask) =>
        decisionWork.run(
          (args) => ask({ args, run: AsyncLocalStorage.snapshot() }),
          () => work(item),
        ),
      (questions) =>
        settleDecisionChoices(questions, (question) => question.args, {
          runInContext: (question, execute) => question.run(execute),
        }),
      concurrency,
    ),
  );
}

export async function runDecisionChoices(
  args: readonly DecisionChoiceArgs[],
): Promise<DecisionChoiceResult[]> {
  if (decisionWork.getStore() && !preparingAiInputs())
    return Promise.all(args.map(runDecisionChoice));
  const settled = await traced("ai.decisions", { questions: args.length }, () =>
    settleDecisionChoices(args, (question) => question),
  );
  const failure = settled.find((result) => result.status === "rejected");
  if (failure) throw failure.reason;
  return settled.flatMap((result) =>
    result.status === "fulfilled" ? [result.value] : [],
  );
}

/** A finite set of independent work: retain ownership and settle every started request. */
async function settleDecisionChoices<T>(
  items: readonly T[],
  questionFor: (item: T) => DecisionChoiceArgs,
  options: {
    cooperative?: boolean;
    runInContext?: (
      item: T,
      execute: () => Promise<DecisionChoiceResult>,
    ) => Promise<DecisionChoiceResult>;
  } = {},
): Promise<(PromiseSettledResult<DecisionChoiceResult> & { item: T })[]> {
  const args = items.map(questionFor);
  const batch = new DecisionRequestBatch(args.length);
  const cache = new AiResponseCacheBatch(args.length);
  const usages = new Map<AiRunContext, number>();
  const settle = async () => {
    const run = () =>
      Promise.allSettled(
        args.map((item, index) => {
          if (!usages.has(item.usage)) usages.set(item.usage, usages.size);
          const execute = () =>
            runDecisionChoiceInternal(item, {
              batch,
              cache,
              index,
              usageGroup: usages.get(item.usage)!,
            }).finally(() => {
              cache.ready(index);
              batch.ready(index);
            });
          return options.runInContext
            ? options.runInContext(items[index]!, execute)
            : execute();
        }),
      );
    return run();
  };
  const settled = await (options.cooperative
    ? withCooperativeAiWork(settle)
    : settle());
  return settled.map((result, index) => ({ ...result, item: items[index]! }));
}

export type DecisionChoiceArgs = {
  feature: AiDecisionFeature;
  subject: string;
  rules: string;
  /** One label per option, in roster order; at least one. */
  choices: readonly string[];
  usage: AiRunContext;
  /**
   * Offer a `none` choice. Default true; false for an exhaustive vocabulary
   * (every product has a category), where "none" would be an invalid value.
   */
  allowNone?: boolean;
  images?: readonly DecisionImage[];
  port?: DecisionPort;
  onTokenUsage?: (usage: {
    inputTokens: number | null;
    outputTokens: number | null;
  }) => void;
  /** Explicit grading/replay override; production routing uses the full question. */
  decisionModel?: SupportedDecisionModel;
};

/** The runner and provenance callers share exactly one pre-cache routing rule. */
export function decisionModelFor(
  args: Pick<DecisionChoiceArgs, "feature" | "decisionModel" | "port"> &
    DecisionChoicePrompt,
  input = buildChoiceInput(args),
): SupportedDecisionModel {
  // Media requires vision even with a text-only override; an explicit vision
  // override (Clef, Clef Flash, Clairic, Clairic Flash, or Luna Decisions) or
  // vision feature model stays pinned.
  if (input.images?.length) {
    if (args.decisionModel && getDecisionModelConfig(args.decisionModel).vision)
      return args.decisionModel;
    if (getDecisionModelConfig(args.feature.model).vision)
      return args.feature.model;
    return VISION_DECISION_MODEL;
  }
  return (
    args.decisionModel ?? (args.port ? args.feature.model : DECISION_MODEL)
  );
}

function buildClairicEnumFields(
  args: Pick<DecisionChoiceArgs, "choices" | "rules">,
) {
  return {
    selection: {
      type: "enum" as const,
      enum: [...args.choices],
      instructions: args.rules,
      nullable: true,
    },
  };
}

async function runClairicEnumDecision(
  args: DecisionChoiceArgs,
  model: SupportedExtractionModel,
  pending?: {
    batch: DecisionRequestBatch;
    cache: AiResponseCacheBatch;
    index: number;
    usageGroup: number;
  },
): Promise<DecisionChoiceResult> {
  // Release any wave slots immediately: Clairic uses its own extraction runner
  // and response cache rather than DecisionRequestBatch's multi-question envelope.
  pending?.cache.ready(pending.index);
  pending?.batch.ready(pending.index);
  if (args.port) {
    throw new Error(`Clairic enum model ${model} does not use DecisionPort.`);
  }
  const extraction = await runClairicExtraction({
    feature: {
      feature: args.feature.feature,
      promptVersion: args.feature.promptVersion,
      cache: args.feature.cache,
      ...(args.feature.collectPayload !== undefined
        ? { collectPayload: args.feature.collectPayload }
        : {}),
      tier: "extraction",
      model,
    },
    state: args.subject,
    fields: buildClairicEnumFields(args),
    images: args.images,
    usage: args.usage,
    model,
    onTokenUsage: args.onTokenUsage,
  });
  const picked = extraction.answers.selection.value;
  const selectedIndex = picked === null ? null : args.choices.indexOf(picked);
  if (selectedIndex !== null && selectedIndex < 0) {
    throw new Error(
      `Clairic returned a choice not present in the offered enum: "${picked}".`,
    );
  }
  // Clairic reports autoregressive sequence confidence rather than a calibrated
  // closed-set distribution; leave probability null and confidence low so
  // picks stay review-only and never auto-qualify.
  return {
    selectedIndex,
    confidence: "low",
    probability: null,
    ranked: [],
  };
}

async function runDecisionChoiceInternal(
  args: DecisionChoiceArgs,
  pending?: {
    batch: DecisionRequestBatch;
    cache: AiResponseCacheBatch;
    index: number;
    usageGroup: number;
  },
): Promise<DecisionChoiceResult> {
  if (args.choices.length > DECISION_MAX_CANDIDATES) {
    throw new Error(
      `The decision model supports at most ${DECISION_MAX_CANDIDATES} choices, got ${args.choices.length}.`,
    );
  }

  if (args.choices.length === 0) {
    throw new Error("A decision needs at least one choice; none were offered.");
  }

  const input = buildChoiceInput(args);
  if (!inputFitsContext(input)) {
    throw new Error(
      `Decision choice input exceeds the ${DECISION_CONTEXT_BYTE_LIMIT}-byte bound.`,
    );
  }

  // Cached entries never expire, so a hit re-derives confidence from its
  // probability rather than replaying the buckets of the code that stored it.
  const validate = (value: unknown): DecisionChoiceResult => {
    const result = z
      .object({
        selectedIndex: z.number().int().nonnegative().nullable(),
        probability: z.number().finite().min(0).max(1).nullable(),
        ranked: z.array(
          z.object({
            index: z.number().int().nonnegative(),
            probability: z.number().finite().min(0).max(1),
          }),
        ),
      })
      .parse(value);
    if (
      result.selectedIndex !== null &&
      result.selectedIndex >= args.choices.length
    ) {
      throw new Error("The decision model cached an unknown candidate key.");
    }
    if (result.ranked.some(({ index }) => index >= args.choices.length)) {
      throw new Error("The decision model cached an unknown ranked choice.");
    }
    return {
      ...result,
      confidence:
        result.probability === null
          ? "low"
          : decisionConfidence(result.probability),
    };
  };
  const model = decisionModelFor(args, input);
  const extractionModel = isExtractionModel(model) ? model : null;
  const feature = { ...args.feature, model };
  const capturedInput = extractionModel
    ? buildClairicRequest({
        state: args.subject,
        fields: buildClairicEnumFields(args),
        images: args.images,
      })
    : input;
  await captureAiInput(
    extractionModel ? { ...feature, tier: "extraction" } : feature,
    args.usage.operation,
    capturedInput,
  );
  if (preparingAiInputs())
    return {
      selectedIndex: null,
      confidence: "low",
      probability: null,
      ranked: [],
    };
  if (args.usage.db && !args.usage.ownAsk && !insideProduce() && !args.port) {
    const kind = modelAskSpecFor(feature);
    const result = await withDirectAnswer(
      args.usage.db,
      {
        ...kind,
        async produce(_input, owner) {
          const value = await runDecisionChoiceInternal(
            {
              ...args,
              usage: askUsage(args.usage, owner),
            },
            pending,
          );
          return {
            output: { value: z.json().parse(value), model: feature.model },
            model: feature.model,
            tier: extractionModel ? "extraction" : feature.tier,
          };
        },
      },
      await retainModelMedia({
        kind: "choice",
        model: feature.model,
        subject: args.subject,
        rules: args.rules,
        choices: [...args.choices],
        allowNone: args.allowNone ?? true,
        images: args.images ? [...args.images] : undefined,
      }),
      {
        runId: args.usage.runId,
        record: args.usage.entity
          ? {
              entity: args.usage.entity.entityKind,
              id: args.usage.entity.entityId,
            }
          : undefined,
      },
    );
    return validate(result.value);
  }
  if (extractionModel) {
    return runClairicEnumDecision(args, extractionModel, pending);
  }
  const nativeFeature: NativeDecisionFeature = {
    ...args.feature,
    // SAFETY: `extractionModel` already returned for `role: "extraction"` models.
    model: model as NativeDecisionModel,
  };
  if (
    input.images?.length &&
    getDecisionModelConfig(nativeFeature.model).gatewayProvider === "workers-ai"
  ) {
    const selector = getDecisionModelConfig(nativeFeature.model).selector;
    const body = JSON.stringify({
      model: nativeFeature.model,
      input: { ...input, model: selector },
    });
    if (new TextEncoder().encode(body).byteLength > 13 * MIB) {
      throw new Error("Clef request body exceeds 13 MiB.");
    }
  }
  return withAiResponseCache({
    enabled:
      nativeFeature.cache &&
      args.usage.applicationCache !== false &&
      !args.port,
    batch: pending ? { batch: pending.cache, index: pending.index } : undefined,
    force: args.usage.force,
    keyInput: {
      feature: nativeFeature.feature,
      model: nativeFeature.model,
      promptVersion: nativeFeature.promptVersion,
      input,
    },
    validate,
    onWait: () => pending?.batch.ready(pending.index),
    onHit: (durationMs, avoidedUsage) => {
      pending?.batch.ready(pending.index);
      return recordApplicationCacheHit(
        nativeFeature,
        args.usage,
        durationMs,
        avoidedUsage,
      );
    },
    compute: async (applicationCacheStatus, recordUsage) => {
      if (args.port) pending?.batch.ready(pending.index);
      let questionUsage: BatchedChoiceResponse["questionUsage"];
      const response = await (args.port
        ? args.port(input)
        : pending
          ? pending.batch
              .request(
                pending.index,
                JSON.stringify([nativeFeature, pending.usageGroup]),
                input,
                (questions) =>
                  requestDecision(
                    questions,
                    args.usage,
                    nativeFeature,
                    applicationCacheStatus,
                  ),
              )
              .then((batched) => {
                questionUsage = batched.questionUsage;
                return batched;
              })
          : requestDecision(
              input,
              args.usage,
              nativeFeature,
              applicationCacheStatus,
            ));
      const reportTokens = (usage: DecisionChoiceResponse["usage"]) =>
        args.onTokenUsage?.({
          inputTokens: usage?.input_tokens ?? null,
          outputTokens: usage?.output_tokens ?? null,
        });
      reportTokens(response.usage);
      questionUsage ??= response.usage;
      let read = readChoice(response, input);
      if ("violation" in read) {
        // A retried answer's entry keeps the usage of both calls.
        if (questionUsage)
          recordUsage({
            inputTokens: questionUsage.input_tokens ?? null,
            outputTokens: questionUsage.output_tokens ?? null,
          });
        // The same roster, alone, past the gateway cache that holds the first
        // answer. A retry that fails for another reason (a budget refusal, a
        // timeout) propagates unchanged so the kernel can wait or retry it.
        const retried = await (args.port
          ? args.port(input)
          : requestDecision(
              input,
              { ...args.usage, force: true },
              nativeFeature,
              applicationCacheStatus,
            ));
        reportTokens(retried.usage);
        questionUsage = retried.usage;
        read = readChoice(retried, input);
        if ("violation" in read)
          throw new DecisionChoiceViolationError(
            `The decision model ${read.violation} twice. Answers: ${JSON.stringify([response.answers, retried.answers])}`,
          );
      }
      if (questionUsage)
        recordUsage({
          inputTokens: questionUsage.input_tokens ?? null,
          outputTokens: questionUsage.output_tokens ?? null,
        });
      return { ...read, confidence: decisionConfidence(read.probability) };
    },
  });
}
