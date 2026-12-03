/**
 * The decision-tier runner: closed-set questions placed with Jev (text) or Clef (images)
 * through shared egress. The chat-tier counterpart is `run-feature.ts`.
 */
import { AsyncLocalStorage } from "node:async_hooks";

import { type Confidence, decisionConfidence } from "@cubby/schemas/ai";
import type { AiUsageTransport } from "@cubby/schemas/telemetry";
import {
  gatewayBaseURL,
  type GatewayResponseInfo,
} from "@cubby/shared/ai/gateway-request";
import {
  getDecisionModelConfig,
  providerFor,
  DECISION_MODEL,
  VISION_DECISION_MODEL,
  type SupportedDecisionModel,
} from "@cubby/shared/ai/models";
import { retryAfterMs } from "@cubby/shared/retry";
import { Effect } from "effect";
import { z } from "zod";

import type { UnparsedError } from "~/lib/error-utils";
import {
  cachedCall,
  type GatewayMetadata,
  gatewayFetch,
} from "~/server/ai/gateway";
import { wrapAiGatewayError } from "~/server/ai/gateway-error";
import {
  buildChoiceInput,
  type DecisionChoiceInput,
  type DecisionChoicePrompt,
  type DecisionImage,
  MIB,
  NONE_KEY,
} from "~/server/ai/policy/decision-choice";
import type { AiDecisionFeature } from "~/server/ai/policy/features";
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
import { insideProduce } from "~/server/kernel/produce-ledger";
import {
  call,
  runEffect,
  Thrown,
  traced,
  Wave,
} from "~/server/lib/effect-runtime";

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
  isGatewayAdmissionWait,
} from "./gateway-egress-client";
import { DECISION_DEADLINE_MS } from "./policy/decision-deadline";

const DECISION_MAX_CHOICES = 255;
/** One slot is reserved for `none`. */
export const DECISION_MAX_CANDIDATES = DECISION_MAX_CHOICES - 1;
const DECISION_MAX_ATTEMPTS = 3;

/** Bound every attempt of this fixed-model transport, including throttled sends. */
export async function decisionRetryMaximum(
  model: SupportedDecisionModel,
  questionCount: number,
) {
  const { quoteAiDecisionRequestUsd } = await import("./pricing");
  const quote = await quoteAiDecisionRequestUsd({
    provider: providerFor(model),
    model,
    questionCount,
  });
  // An invalid choice can trigger one independent repair, with its own throttle retries.
  return quote ? quote.maxCostUsd * 2 * DECISION_MAX_ATTEMPTS : null;
}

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

const decisionChoiceResponseSchema = z.object({
  answers: z.object({
    selection: z.object({
      type: z.literal("choice"),
      choice: z.string(),
      confidence: z.number().finite().min(0).max(1),
      probabilities: z.record(z.string(), z.number().finite().min(0).max(1)),
    }),
  }),
  usage: z
    .object({
      input_tokens: z.number().int().nonnegative().optional(),
      output_tokens: z.number().int().nonnegative().optional(),
    })
    .optional(),
});
export type DecisionChoiceResponse = z.infer<
  typeof decisionChoiceResponseSchema
>;

export interface DecisionChoiceResult {
  selectedIndex: number | null;
  confidence: Confidence;
  /** The decision model's calibrated probability for the selected choice, before bucketing. */
  probability: number;
  /**
   * Every candidate's calibrated probability, desc by probability, `none`
   * excluded — the winner is `ranked[0]` (barring a probability tie). A
   * caller wanting runners-up filters out `selectedIndex` itself.
   */
  ranked: { index: number; probability: number }[];
}

/**
 * The one seam tests fake: the model answer for an input, not the transport.
 * Production always runs the real transport, so a model failure throws instead
 * of answering from another model.
 */
export type DecisionPort = (
  input: DecisionChoiceInput,
) => Promise<DecisionChoiceResponse>;

/** The answer in a successful response body, whichever wire shape carries it. */
function parseDecisionResponse(
  body: string,
  questionKeys: readonly string[],
): DecisionQuestionsResponse {
  let decoded: unknown;
  try {
    decoded = JSON.parse(body);
  } catch {
    // SILENT: a non-JSON body fails every shape below and is quoted there.
    decoded = undefined;
  }
  const schema = z.object({
    answers: z.record(
      z.string(),
      decisionChoiceResponseSchema.shape.answers.shape.selection,
    ),
    usage: decisionChoiceResponseSchema.shape.usage,
  });
  const run = z
    .object({
      result: z.object({ state: z.literal("Completed"), result: schema }),
    })
    .safeParse(decoded);
  const enveloped = z.object({ result: schema }).safeParse(decoded);
  const direct = schema.safeParse(decoded);
  const result = run.success
    ? run.data.result.result
    : enveloped.success
      ? enveloped.data.result
      : direct.success
        ? direct.data
        : undefined;
  if (
    result &&
    Object.keys(result.answers).length === questionKeys.length &&
    questionKeys.every((key) => result.answers[key])
  )
    return result;
  // The raw body carries an unfinished run's state and the API's `errors`.
  throw new Error(
    `Decision model returned an invalid choice response. Unexpected question set or answer. Body: ${body}`,
  );
}

function requestDecision(
  input: DecisionQuestionsInput,
  ctx: AiRunContext,
  feature: AiDecisionFeature,
  applicationCacheStatus: ApplicationCacheStatus,
): Promise<DecisionQuestionsResponse> {
  const startedAt = performance.now();
  const selector = getDecisionModelConfig(feature.model).selector;
  const questionKeys = Object.keys(input.questions);
  const body = JSON.stringify(selector ? { ...input, model: selector } : input);
  // Suspended async frames retain their parameters even after the last use.
  // Keep combined evidence out of that frame; only the retry body must survive.
  return sendDecisionRequest(
    { body, questionKeys, startedAt },
    ctx,
    feature,
    applicationCacheStatus,
  );
}

async function sendDecisionRequest(
  request: { body: string; questionKeys: readonly string[]; startedAt: number },
  ctx: AiRunContext,
  feature: AiDecisionFeature,
  applicationCacheStatus: ApplicationCacheStatus,
): Promise<DecisionQuestionsResponse> {
  const { body: requestBody, questionKeys, startedAt } = request;
  const metadata: GatewayMetadata = {
    feature: feature.feature,
    operation: ctx.operation,
  };
  if (ctx.entity) metadata.entityKind = ctx.entity.entityKind;
  let transport: AiUsageTransport = "unknown";
  // The last attempt's response; a throttled retry replaces the earlier one.
  let gateway: GatewayResponseInfo | undefined;
  const fetch = gatewayFetch("workers-ai", {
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

  let attempt = 0;
  /** One usage row per request, unless admission made it wait before any send. */
  const recordUsage = (parsed?: DecisionQuestionsResponse, waited = false) =>
    call(async () => {
      if (!waited || gateway)
        await recordFeatureUsage(feature, ctx, {
          transport,
          inputTokens: parsed?.usage?.input_tokens ?? null,
          outputTokens: parsed?.usage?.output_tokens ?? null,
          durationMs: Math.max(0, Math.round(performance.now() - startedAt)),
          applicationCacheStatus,
          attempt,
          status: parsed ? "succeeded" : "failed",
          gatewayLogId: gateway?.gatewayLogId,
          gatewayCacheStatus: gateway?.gatewayCacheStatus,
        });
    }).pipe(Effect.andThen(Effect.annotateCurrentSpan({ attempt, transport })));
  const refused = (error: UnparsedError) => Effect.fail(new Thrown(error));
  return runEffect(
    Effect.gen(function* () {
      for (;;) {
        attempt += 1;
        const { response, body } = yield* Effect.tryPromise({
          try: async (signal) => {
            const response = await fetch(
              `${gatewayBaseURL("workers-ai")}/run/${feature.model}`,
              {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: requestBody,
                signal,
              },
            );
            return { response, body: await response.text().catch(() => "") };
          },
          catch: (error) => new Thrown(error),
        });
        if (response.ok)
          return yield* call(() => parseDecisionResponse(body, questionKeys));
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
              : "workers-ai",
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
): { violation: string } | Omit<DecisionChoiceResult, "confidence"> {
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

/**
 * Two branches of one work item whose questions join the same wave: a branch's
 * question waits until the other branch asks or ends. Every started branch
 * settles before the first failure surfaces, in branch order.
 */
export async function settleDecisionBranches<A, B>(
  first: () => Promise<A>,
  second: () => Promise<B>,
): Promise<[A, B]> {
  const ask = preparingAiInputs() ? undefined : decisionWork.getStore();
  // Each held question joins the owning wave on its own, so one refused
  // question fails alone.
  const wave =
    ask &&
    new Wave<{ args: DecisionChoiceArgs }, DecisionChoiceResult>(
      "ai.decision.branches",
      2,
      ([question]) =>
        call(() => ask(question!.args)).pipe(Effect.map((result) => [result])),
      { fits: () => false },
    );
  const branch = <V>(index: number, run: () => Promise<V>) =>
    wave
      ? decisionWork.run(
          (args) => wave.ask(index, { args }),
          () => run().finally(() => wave.pass(index)),
        )
      : run();
  const [a, b] = await Promise.allSettled([
    branch(0, first),
    branch(1, second),
  ]);
  if (a.status === "rejected") throw a.reason;
  if (b.status === "rejected") throw b.reason;
  return [a.value, b.value];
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
export async function settleDecisionChoices<T>(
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
  const settle = () =>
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
  // Media requires vision even with a text override. An injected port keeps
  // the declared feature model unless its caller explicitly overrides it.
  if (input.images?.length) return VISION_DECISION_MODEL;
  return (
    args.decisionModel ?? (args.port ? args.feature.model : DECISION_MODEL)
  );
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
        probability: z.number().finite().min(0).max(1),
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
    return { ...result, confidence: decisionConfidence(result.probability) };
  };
  const feature = { ...args.feature, model: decisionModelFor(args, input) };
  await captureAiInput(feature, args.usage.operation, input);
  if (preparingAiInputs())
    return {
      selectedIndex: null,
      confidence: "low",
      probability: 0,
      ranked: [],
    };
  if (args.usage.db && !args.usage.ownAsk && !insideProduce() && !args.port) {
    const { modelAskFor } = await import("./model-asks");
    const { withAsk } = await import("~/server/kernel/api");
    const kind = modelAskFor(feature);
    const result = await withAsk(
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
            tier: feature.tier,
          };
        },
      },
      await (
        await import("./model-media")
      ).retainModelMedia({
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
  if (input.images?.length) {
    const selector = getDecisionModelConfig(feature.model).selector;
    const body = JSON.stringify({
      model: feature.model,
      input: { ...input, model: selector },
    });
    if (new TextEncoder().encode(body).byteLength > 13 * MIB) {
      throw new Error("Clef request body exceeds 13 MiB.");
    }
  }
  return withAiResponseCache({
    enabled:
      feature.cache && args.usage.applicationCache !== false && !args.port,
    batch: pending ? { batch: pending.cache, index: pending.index } : undefined,
    force: args.usage.force,
    keyInput: {
      feature: feature.feature,
      model: feature.model,
      promptVersion: feature.promptVersion,
      input,
    },
    validate,
    onWait: () => pending?.batch.ready(pending.index),
    onHit: (durationMs, avoidedUsage) => {
      pending?.batch.ready(pending.index);
      return recordApplicationCacheHit(
        feature,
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
                JSON.stringify([feature, pending.usageGroup]),
                input,
                (questions) =>
                  requestDecision(
                    questions,
                    args.usage,
                    feature,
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
              feature,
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
              feature,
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
