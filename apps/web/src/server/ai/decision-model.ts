/**
 * The decision-tier runner: closed-set text questions on the shared funding
 * ladder (`TEXT_DECISION_MODELS`, or `INCLUDED_TEXT_DECISION_MODELS` when
 * `funding: "included"`), vision questions on `VISION_DECISION_MODEL`, and
 * explicit enum extraction overrides on Clairic. The chat-tier counterpart is
 * `run-feature.ts`.
 */
import { AsyncLocalStorage } from "node:async_hooks";

import { type Confidence, decisionConfidence } from "@cubby/schemas/ai";
import { creditFundingFor } from "@cubby/schemas/values/ai/funding";
import {
  getDecisionModelConfig,
  INCLUDED_TEXT_DECISION_MODELS,
  isExtractionModel,
  DECISION_MODEL,
  supportedDecisionModelSchema,
  TEXT_DECISION_MODELS,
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
import { z } from "zod";

import { findErrorCause } from "~/lib/error-diagnostics";
import { findFundingWait } from "~/server/ai/budget";
import { withDirectAnswer } from "~/server/ai/direct-answer";
import { GatewayProviderStopError } from "~/server/ai/gateway-egress-client";
import { gatewayBaseURL } from "~/server/ai/gateway-request";
import {
  cubbyPiClassifierProviders,
  piTokenUsage,
} from "~/server/ai/pi-providers";
import {
  buildChoiceInput,
  type DecisionChoiceInput,
  type DecisionChoicePrompt,
  type DecisionImage,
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
} from "~/server/ai/usage";
import { traced } from "~/server/lib/effect-runtime";

import { buildClairicRequest, runClairicExtraction } from "./clairic-model";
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
import { modelAskSpecFor } from "./model-ask-spec";
import { retainModelMedia } from "./model-media";
import {
  assertWorkersAiBodyFits,
  isRecord,
  type NativeExchange,
  postJson,
  sendNativeInference,
  unwrapWorkersAiPayload,
} from "./native-inference";

const DECISION_MAX_CHOICES = 255;
/** One slot is reserved for `none`. */
export const DECISION_MAX_CANDIDATES = DECISION_MAX_CHOICES - 1;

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
  const payload =
    route === "openai" ? decoded : unwrapWorkersAiPayload(decoded);
  if (!isRecord(payload)) throw invalid();
  if (route !== "openai") {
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
  rawBody: string,
): DecisionQuestionsResponse {
  const bodySuffix = rawBody ? ` Body: ${rawBody}` : "";
  if (result.stopReason !== "stop") {
    const detail = result.errorMessage ?? `stopReason=${result.stopReason}`;
    throw new Error(
      `Decision model returned an invalid choice response. Unexpected question set or answer. ${detail}${bodySuffix}`,
    );
  }
  const usage = validateRawDecisionPayload(
    route,
    rawBody,
    questionKeys,
    bodySuffix,
  );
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
  return { answers, usage };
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

/** pi-ai has no Gemini Decisions adapter. */
function classifyGemini(
  model: NativeDecisionModel,
  context: ClassifierContext,
): NativeExchange<ClassifierResult> {
  if (context.images?.length)
    throw new Error("Gemini Decisions expects text evidence.");
  const post = postJson(
    `${gatewayBaseURL("google-ai-studio")}/v1beta/decisions`,
    JSON.stringify({
      model,
      input: context.state.state,
      questions: context.questions,
    }),
  );
  return async (send, signal) => {
    const response = await post(send, signal);
    // The sender handles a non-2xx response from its original body.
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
  };
}

function classifyThroughPi(
  model: NativeDecisionModel,
  context: ClassifierContext,
  rawImages: DecisionQuestionsInput["images"],
  imagesFirst: boolean,
): NativeExchange<ClassifierResult> {
  const config = getDecisionModelConfig(model);
  const piModelId = config.piModelId ?? model;
  return async (send, signal) => {
    const sendWorkersAi: typeof fetch = async (_input, init) => {
      const response = await send(
        `${gatewayBaseURL("workers-ai")}/run/${model}`,
        {
          ...init,
          body: rewriteWorkersAiRequest(
            model,
            config.selector,
            init?.body,
            rawImages,
            imagesFirst,
          ),
        },
      );
      if (!response.ok) return response;
      return new Response(
        normalizeWorkersAiResponseBody(await response.text()),
        response,
      );
    };
    const models = createModels();
    for (const provider of cubbyPiClassifierProviders((route) =>
      route === "workers-ai" ? sendWorkersAi : send,
    )) {
      models.setProvider(provider);
    }
    const resolved = models.getModelOfType(
      "classifier",
      config.gatewayProvider,
      piModelId,
    );
    if (!resolved)
      throw new Error(
        `pi-ai does not declare classifier ${config.gatewayProvider}/${piModelId}`,
      );
    return models.classify(resolved, context, { maxRetries: 0, signal });
  };
}

/**
 * OpenAI Decisions is priced from pi-ai's SDK catalog and always runs on
 * credit. Every other route is priced from the live snapshot by token count.
 */
function decisionUsage(
  route: DecisionGatewayProvider,
  result: ClassifierResult,
  usage: DecisionQuestionsResponse["usage"],
) {
  if (route !== "openai")
    return {
      inputTokens: usage?.input_tokens ?? null,
      outputTokens: usage?.output_tokens ?? null,
    };
  const priced = piTokenUsage(result);
  return {
    ...priced,
    costEvidence: priced.costEvidence && {
      ...priced.costEvidence,
      billingReason: "subscriber_credit" as const,
    },
  };
}

// Suspended async frames retain their parameters even after the last use, so
// this one is synchronous: only the classifier request survives the send.
function requestDecision(
  input: DecisionQuestionsInput,
  ctx: AiRunContext,
  feature: NativeDecisionFeature,
  applicationCacheStatus: ApplicationCacheStatus,
): Promise<DecisionQuestionsResponse> {
  const route = getDecisionModelConfig(feature.model).gatewayProvider;
  const questionKeys = Object.keys(input.questions);
  const images = decisionImagesToImageContent(input.images);
  const context: ClassifierContext = {
    state: { state: input.state },
    ...(images ? { images } : {}),
    questions: input.questions,
  };
  return sendNativeInference({
    label: "Decision",
    span: {
      name: "ai.decision.request",
      attributes: { questions: questionKeys.length },
    },
    feature,
    ctx,
    applicationCacheStatus,
    exchange:
      route === "google-ai-studio"
        ? classifyGemini(feature.model, context)
        : classifyThroughPi(
            feature.model,
            context,
            input.images,
            Object.keys(input)[0] === "images",
          ),
    decode: (result, rawBody) => {
      const answer = readClassifierResult(route, result, questionKeys, rawBody);
      return { answer, usage: decisionUsage(route, result, answer.usage) };
    },
  });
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
    runInContext?: (
      item: T,
      execute: () => Promise<DecisionChoiceResult>,
    ) => Promise<DecisionChoiceResult>;
  } = {},
): Promise<(PromiseSettledResult<DecisionChoiceResult> & { item: T })[]> {
  const args = items.map(questionFor);
  const usages = new Map<AiRunContext, number>();
  for (const item of args) {
    if (!usages.has(item.usage)) usages.set(item.usage, usages.size);
  }
  const results = Array.from<
    PromiseSettledResult<DecisionChoiceResult> & { item: T }
  >({ length: items.length });
  const fundingWaits = new Map<number, ReturnType<typeof findFundingWait>>();
  let active = items.map((_, index) => index);

  for (let rung = 0; active.length > 0; rung += 1) {
    const batch = new DecisionRequestBatch(active.length);
    const cache = new AiResponseCacheBatch(active.length);
    const wave = await Promise.allSettled(
      active.map((itemIndex, waveIndex) => {
        const item = args[itemIndex]!;
        const execute = () =>
          runDecisionChoiceAtRung(item, rung, {
            batch,
            cache,
            index: waveIndex,
            usageGroup: usages.get(item.usage)!,
          }).finally(() => {
            cache.ready(waveIndex);
            batch.ready(waveIndex);
          });
        return options.runInContext
          ? options.runInContext(items[itemIndex]!, execute)
          : execute();
      }),
    );
    const nextWave: number[] = [];
    for (const [waveIndex, settled] of wave.entries()) {
      const itemIndex = active[waveIndex]!;
      const item = items[itemIndex]!;
      if (settled.status === "fulfilled") {
        results[itemIndex] = { ...settled, item };
        continue;
      }
      const fallback = nextDecisionRungError(
        args[itemIndex]!,
        rung,
        settled.reason,
        fundingWaits.get(itemIndex),
      );
      if (fallback.kind === "advance") {
        fundingWaits.set(itemIndex, fallback.fundingWait);
        nextWave.push(itemIndex);
      } else {
        results[itemIndex] = {
          status: "rejected",
          reason: fallback.error,
          item,
        };
      }
    }
    active = nextWave;
  }
  return results;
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
  /** Receives the actual model that answered (including fallback or stored hits). */
  onAnswered?: (model: SupportedDecisionModel) => void;
  /** Explicit grading/replay override; production routing uses the full question. */
  decisionModel?: SupportedDecisionModel;
};

/**
 * The ordered decision models eligible for a question. Vision questions stay
 * pinned to a single vision model (Clef-2 by default); text questions walk
 * `TEXT_DECISION_MODELS` (or `INCLUDED_TEXT_DECISION_MODELS` when
 * `usage.funding === "included"`) advancing only on classified funding refusals.
 */
export function decisionModelsFor(
  args: Pick<DecisionChoiceArgs, "feature" | "decisionModel" | "port"> &
    DecisionChoicePrompt & {
      usage?: Partial<AiRunContext>;
    },
  input = buildChoiceInput(args),
): readonly SupportedDecisionModel[] {
  // Media requires vision even with a text-only override; an explicit vision
  // override (Clef, Clairic, Clairic Flash, or Luna Decisions) or vision
  // feature model stays pinned.
  if (input.images?.length) {
    if (args.decisionModel && getDecisionModelConfig(args.decisionModel).vision)
      return [args.decisionModel];
    if (getDecisionModelConfig(args.feature.model).vision)
      return [args.feature.model];
    return [VISION_DECISION_MODEL];
  }
  if (args.decisionModel) return [args.decisionModel];
  if (args.port) return [args.feature.model];
  // Vision features (e.g. cookbook image triage when an image is omitted or
  // oversized) stay pinned to their declared vision model.
  if (getDecisionModelConfig(args.feature.model).vision)
    return [args.feature.model];
  const funding = args.usage?.funding;
  if (funding === "included") return INCLUDED_TEXT_DECISION_MODELS;
  if (funding !== undefined) {
    const matching = TEXT_DECISION_MODELS.filter(
      (model) =>
        creditFundingFor(getDecisionModelConfig(model).gatewayProvider) ===
        funding,
    );
    return matching.length ? matching : [DECISION_MODEL];
  }
  return TEXT_DECISION_MODELS;
}

/** The runner and provenance callers share exactly one pre-cache routing rule. */
export function decisionModelFor(
  args: Parameters<typeof decisionModelsFor>[0],
  input = buildChoiceInput(args),
): SupportedDecisionModel {
  return decisionModelsFor(args, input)[0]!;
}

function isConfigurationStop(error: unknown) {
  return (
    findErrorCause(
      error,
      (cause): cause is GatewayProviderStopError =>
        cause instanceof GatewayProviderStopError &&
        cause.kind === "configuration",
    ) !== undefined
  );
}

function nextDecisionRungError(
  args: DecisionChoiceArgs,
  rung: number,
  error: unknown,
  priorWait: ReturnType<typeof findFundingWait>,
):
  | {
      kind: "advance";
      fundingWait: NonNullable<ReturnType<typeof findFundingWait>>;
    }
  | { kind: "stop"; error: unknown } {
  const models = decisionModelsFor(args);
  const wait = findFundingWait(error);
  if (wait) {
    const earliest =
      !priorWait || wait.until < priorWait.until ? wait : priorWait;
    if (rung + 1 < models.length)
      return { kind: "advance", fundingWait: earliest };
    return { kind: "stop", error: earliest };
  }
  // An unavailable fallback must not discard the primary route's funding retry.
  if (priorWait && isConfigurationStop(error))
    return { kind: "stop", error: priorWait };
  return { kind: "stop", error };
}

function buildClairicEnumFields(
  args: Pick<DecisionChoiceArgs, "choices" | "rules" | "allowNone">,
) {
  return {
    selection: {
      type: "enum" as const,
      enum: [...args.choices],
      instructions: args.rules,
      nullable: args.allowNone ?? true,
    },
  };
}

interface PendingDecision {
  batch: DecisionRequestBatch;
  cache: AiResponseCacheBatch;
  index: number;
  usageGroup: number;
}

async function runClairicEnumDecision(
  args: DecisionChoiceArgs,
  model: SupportedExtractionModel,
  pending?: PendingDecision,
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
    onTokenUsage: args.onTokenUsage,
  });
  const picked = extraction.answers.selection.value;
  if (picked === null && args.allowNone === false)
    throw new DecisionChoiceViolationError(
      "Clairic abstained from an exhaustive choice.",
    );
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

function prepareDecisionChoice(args: DecisionChoiceArgs) {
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
    if (result.selectedIndex === null && args.allowNone === false)
      throw new DecisionChoiceViolationError(
        "The decision model abstained from an exhaustive choice.",
      );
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
  const models = decisionModelsFor(args, input);
  return { input, validate, models, primaryModel: models[0]! };
}

async function runDecisionChoiceWithDirectAnswer(
  args: DecisionChoiceArgs,
  models: readonly SupportedDecisionModel[],
  primaryModel: SupportedDecisionModel,
  validate: (value: unknown) => DecisionChoiceResult,
  produceAnswer: () => Promise<{
    value: DecisionChoiceResult;
    model: SupportedDecisionModel;
  }>,
): Promise<DecisionChoiceResult> {
  const feature = { ...args.feature, model: primaryModel };
  const kind = modelAskSpecFor(feature);
  const result = await withDirectAnswer(
    args.usage.db!,
    {
      ...kind,
      async produce() {
        const answered = await produceAnswer();
        return {
          output: {
            value: z.json().parse(answered.value),
            model: answered.model,
          },
          model: answered.model,
          tier: isExtractionModel(answered.model) ? "extraction" : feature.tier,
        };
      },
    },
    await retainModelMedia({
      kind: "choice",
      model: primaryModel,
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
      force: args.usage.force,
      accepts: (stored) => {
        const storedModel = supportedDecisionModelSchema.safeParse(
          stored.model,
        ).data;
        if (!storedModel || !models.includes(storedModel)) return false;
        try {
          validate(stored.value);
          return true;
        } catch {
          return false;
        }
      },
    },
  );
  const answeredModel =
    supportedDecisionModelSchema.safeParse(result.model).data ?? primaryModel;
  args.onAnswered?.(answeredModel);
  args.usage.onDecisionAnswered?.(answeredModel);
  return validate(result.value);
}

async function runDecisionChoiceAtRung(
  args: DecisionChoiceArgs,
  rung: number,
  pending: PendingDecision,
): Promise<DecisionChoiceResult> {
  const { input, validate, models, primaryModel } = prepareDecisionChoice(args);
  const model = models[rung]!;
  if (rung === 0) {
    const extractionModel = isExtractionModel(primaryModel)
      ? primaryModel
      : null;
    const feature = { ...args.feature, model: primaryModel };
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
  }
  if (args.usage.db && !args.usage.ownAsk && !insideProduce() && !args.port) {
    return runDecisionChoiceWithDirectAnswer(
      args,
      models,
      primaryModel,
      validate,
      async () => ({
        value: await executeDecisionChoice(
          { ...args, usage: { ...args.usage, applicationCache: false } },
          input,
          model,
          validate,
          pending,
        ),
        model,
      }),
    );
  }
  const value = await executeDecisionChoice(
    args,
    input,
    model,
    validate,
    pending,
  );
  args.onAnswered?.(model);
  args.usage.onDecisionAnswered?.(model);
  return value;
}

async function runDecisionChoiceInternal(
  args: DecisionChoiceArgs,
): Promise<DecisionChoiceResult> {
  const { input, validate, models, primaryModel } = prepareDecisionChoice(args);
  const extractionModel = isExtractionModel(primaryModel) ? primaryModel : null;
  const feature = { ...args.feature, model: primaryModel };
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
  const executeLadder = async (
    runArgs: DecisionChoiceArgs,
  ): Promise<{
    value: DecisionChoiceResult;
    model: SupportedDecisionModel;
  }> => {
    let fundingWait: ReturnType<typeof findFundingWait>;
    for (let rung = 0; rung < models.length; rung += 1) {
      const candidateModel = models[rung]!;
      try {
        const value = await executeDecisionChoice(
          runArgs,
          input,
          candidateModel,
          validate,
        );
        return { value, model: candidateModel };
      } catch (error) {
        const fallback = nextDecisionRungError(
          runArgs,
          rung,
          error,
          fundingWait,
        );
        if (fallback.kind === "advance") {
          fundingWait = fallback.fundingWait;
          continue;
        }
        throw fallback.error;
      }
    }
    throw fundingWait ?? new Error("Decision question has no eligible model.");
  };
  if (args.usage.db && !args.usage.ownAsk && !insideProduce() && !args.port) {
    return runDecisionChoiceWithDirectAnswer(
      args,
      models,
      primaryModel,
      validate,
      () =>
        executeLadder({
          ...args,
          usage: { ...args.usage, applicationCache: false },
        }),
    );
  }
  const answered = await executeLadder(args);
  args.onAnswered?.(answered.model);
  args.usage.onDecisionAnswered?.(answered.model);
  return answered.value;
}

async function executeDecisionChoice(
  args: DecisionChoiceArgs,
  input: ReturnType<typeof buildChoiceInput>,
  model: SupportedDecisionModel,
  validate: (value: unknown) => DecisionChoiceResult,
  pending?: PendingDecision,
): Promise<DecisionChoiceResult> {
  if (isExtractionModel(model))
    return runClairicEnumDecision(args, model, pending);
  const nativeFeature: NativeDecisionFeature = { ...args.feature, model };
  if (
    input.images?.length &&
    getDecisionModelConfig(nativeFeature.model).gatewayProvider === "workers-ai"
  ) {
    const { selector } = getDecisionModelConfig(nativeFeature.model);
    assertWorkersAiBodyFits("Clef", {
      model: nativeFeature.model,
      input: { ...input, model: selector },
    });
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
        const firstViolation = read.violation;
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
            `The decision model first ${firstViolation}, then ${read.violation}. Answers: ${JSON.stringify([response.answers, retried.answers])}`,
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
