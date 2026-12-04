import { FLEX_RATE_MULTIPLIER, type AiCostEvidence } from "./pricing";
import {
  createProvider,
  isModelType,
  type Api,
  type ClassifierApi,
  type ClassifierModel,
  type Model,
  type Provider,
  type ProviderClassifier,
  type ProviderStreams,
  type AssistantMessage,
  type AssistantMessageEventStream,
  type AssistantMessageEvent,
  type StreamOptions,
  type ProviderStreamOptions,
} from "@earendil-works/pi-ai";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";
import { anthropicMessagesApi } from "@earendil-works/pi-ai/api/anthropic-messages.lazy";
import { cloudflareWorkersAISystemOneApi } from "@earendil-works/pi-ai/api/cloudflare-workers-ai-system-one.lazy";
import { openAIDecisionsApi } from "@earendil-works/pi-ai/api/openai-decisions.lazy";
import { openAIResponsesApi } from "@earendil-works/pi-ai/api/openai-responses.lazy";
import { anthropicProvider } from "@earendil-works/pi-ai/providers/anthropic";
import { cloudflareWorkersAIProvider } from "@earendil-works/pi-ai/providers/cloudflare-workers-ai";
import { openaiProvider } from "@earendil-works/pi-ai/providers/openai";

import { z } from "zod";

import { classifyFundingRefusal } from "./funding-refusal";
import {
  gatewayBaseURL,
  gatewayResponseInfo,
  type InferenceFunding,
} from "./gateway-request";
import {
  anthropicChatModelSchema,
  CHAT_TIER_MODELS,
  type ChatGatewayProvider,
  type ChatTier,
  chatTierOf,
  type DecisionGatewayProvider,
  getChatModelConfig,
  getDecisionModelConfig,
  openAiChatModelSchema,
  openAiDecisionModelSchema,
  supportedChatModelSchema,
  type SupportedChatModel,
  workersAiDecisionModelSchema,
} from "./models";

/**
 * Cubby's chat models as pi-ai providers, one per AI Gateway route. Both the
 * web Worker and the purchase agent build their `Models` from this, so a
 * model id, its limits, and its price are declared once. The transport is the
 * caller's: the agent passes its AI-binding `gateway.run` shim, the web Worker
 * its `gatewayFetch`. Every request therefore rides the Gateway; the base URLs
 * are the unroutable placeholders only those shims resolve.
 */
export type GatewayFetchFor = (
  provider: ChatGatewayProvider,
  /** Marks the call unbilled: a ChatGPT plan response pi-ai must not price. */
  onUnbilledResponse?: () => void,
  funding?: InferenceFunding,
) => typeof fetch;

export type ClassifierGatewayFetchFor = (
  provider: DecisionGatewayProvider,
  /** Marks the call unbilled: e.g. a gateway cache HIT pi-ai must not price. */
  onUnbilledResponse?: () => void,
) => typeof fetch;

/** Providers SDKs refuse to run without some key; the shims strip it. */
function gatewayAuth(route: ChatGatewayProvider | DecisionGatewayProvider) {
  return {
    apiKey: {
      name: `Cubby ${route} Gateway transport`,
      resolve: async () => ({
        auth: { apiKey: "cf-aig-gateway" },
        source: "Cloudflare AI Gateway",
      }),
    },
  };
}

const comparisonCosts = new WeakMap<object, number>();
/** Answers OpenAI served at the flex tier, which pi priced at its rates. */
const flexMessages = new WeakSet<object>();
const comparisonEvidence = new WeakMap<object, AiCostEvidence["standard"]>();

function costRatesFor(cost: Model<Api>["cost"], prompt: number) {
  return (
    (cost.tiers ?? [])
      .filter((tier) => prompt > tier.inputTokensAbove)
      .reduce<NonNullable<Model<Api>["cost"]["tiers"]>[number] | undefined>(
        (widest, tier) =>
          widest && widest.inputTokensAbove >= tier.inputTokensAbove
            ? widest
            : tier,
        undefined,
      ) ?? cost
  );
}

function throughFetch(
  streams: ProviderStreams,
  fetchForCall: (onUnbilledResponse: () => void) => typeof fetch,
): ProviderStreams {
  const run = (
    start: (fetchFn: typeof fetch) => AssistantMessageEventStream,
    model: Model<Api>,
  ) => {
    const capturedAt = new Date().toISOString();
    let unbilled = false;
    const markUnbilled = () => {
      unbilled = true;
    };
    const fetchFn = fetchForCall(markUnbilled);
    // A gateway cache HIT replays a stored answer the gateway does not bill;
    // its tokens stay as evidence and its transport stays `gateway`.
    const source = start(async (input, init) => {
      const response = await fetchFn(input, init);
      if (gatewayResponseInfo(response).gatewayCacheStatus === "hit")
        markUnbilled();
      return response;
    });
    const output = createAssistantMessageEventStream();
    const normalize = (message: AssistantMessage) => {
      // Agent turns cannot execute partial tool calls. Rust extraction bypasses
      // pi-ai and retains incomplete roots for its own truncation recovery.
      if (message.rawStopReason?.split(".", 1)[0] === "incomplete") {
        message.stopReason = "error";
        message.errorMessage ??= `Response incomplete: ${message.rawStopReason}`;
      }
      const prompt =
        message.usage.input +
        message.usage.cacheRead +
        message.usage.cacheWrite;
      const rates = costRatesFor(model.cost, prompt);
      // pi prices a flex answer at the published flex rates; the message
      // carries no tier, so the halved cost is the evidence of it.
      const full =
        (message.usage.input * rates.input +
          message.usage.output * rates.output +
          message.usage.cacheRead * rates.cacheRead +
          message.usage.cacheWrite * rates.cacheWrite) /
        1_000_000;
      const flex =
        full > 0 &&
        Math.abs(message.usage.cost.total - full * FLEX_RATE_MULTIPLIER) <=
          full * 1e-6;
      if (flex) flexMessages.add(message);
      const tier = flex ? FLEX_RATE_MULTIPLIER : 1;
      comparisonEvidence.set(message, {
        source: "estimate",
        pricingSource: "pi_sdk",
        pricingSnapshot: {
          provider: model.provider,
          model: model.id,
          capturedAt,
          rates: {
            input: rates.input * tier,
            output: rates.output * tier,
            cache_read: rates.cacheRead * tier,
            cache_write: rates.cacheWrite * tier,
          },
        },
      });
      if (unbilled) {
        if (message.usage.cost.total !== 0 || !comparisonCosts.has(message))
          comparisonCosts.set(message, message.usage.cost.total);
        message.usage.cost = {
          input: 0,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
          total: 0,
        };
      }
    };
    // pi-ai's event stream resolves generation failures as terminal error
    // events; its iterator and result promise do not reject.
    void (async () => {
      for await (const event of source) {
        const message =
          event.type === "done"
            ? event.message
            : event.type === "error"
              ? event.error
              : event.partial;
        normalize(message);
        if (event.type === "done" && message.stopReason === "error")
          output.push({ type: "error", reason: "error", error: message });
        else output.push(event);
      }
      const result = await source.result();
      normalize(result);
      output.end(result);
    })();
    return output;
  };
  return {
    stream: (model, context, options) =>
      run(
        (fetch) => streams.stream(model, context, { ...options, fetch }),
        model,
      ),
    streamSimple: (model, context, options) =>
      run(
        (fetch) => streams.streamSimple(model, context, { ...options, fetch }),
        model,
      ),
  };
}

const PDF_DATA_URL = "data:application/pdf;base64,";

const responsesContentPart = z.looseObject({
  type: z.string(),
  image_url: z.string().optional(),
});
const responsesContent = z.union([z.string(), z.array(responsesContentPart)]);
/** The part of a Responses request this rewrite touches; the rest passes through. */
const responsesRequest = z.looseObject({
  input: z.array(
    z.looseObject({
      content: responsesContent.optional(),
      output: responsesContent.optional(),
    }),
  ),
});
type ResponsesContentPart = z.infer<typeof responsesContentPart>;

/**
 * pi-ai's only binary content type is an image, so a PDF (a receipt) leaves
 * it as an `input_image` carrying a PDF data URL, which the Responses API
 * rejects. A PDF must be an `input_file`.
 */
function pdfAsInputFile(part: ResponsesContentPart) {
  return part.type === "input_image" && part.image_url?.startsWith(PDF_DATA_URL)
    ? {
        type: "input_file",
        filename: "evidence.pdf",
        file_data: part.image_url,
      }
    : part;
}

function normalizePdfParts(
  content: z.infer<typeof responsesContent> | undefined,
) {
  return Array.isArray(content) ? content.map(pdfAsInputFile) : content;
}

function withPdfInputFiles(fetchFn: typeof fetch): typeof fetch {
  return (input, init) => {
    const body = init?.body;
    if (!body || !String(body).includes(PDF_DATA_URL))
      return fetchFn(input, init);
    const request = responsesRequest.parse(JSON.parse(String(body)));
    return fetchFn(input, {
      ...init,
      body: JSON.stringify({
        ...request,
        input: request.input.map((item) => ({
          ...item,
          content: normalizePdfParts(item.content),
          output: normalizePdfParts(item.output),
        })),
      }),
    });
  };
}

const pdfJson = z.json();
type PdfJson = z.infer<typeof pdfJson>;

/** PDFs occur both in user content and nested MCP tool results. */
function anthropicDocumentParts(value: PdfJson): PdfJson {
  if (Array.isArray(value)) return value.map(anthropicDocumentParts);
  if (value === null || typeof value !== "object") return value;
  const source = value.source;
  const pdf =
    value.type === "image" &&
    source !== null &&
    typeof source === "object" &&
    !Array.isArray(source) &&
    source.media_type === "application/pdf";
  return Object.fromEntries(
    Object.entries(value).map(([key, entry]) => [
      key,
      key === "type" && pdf ? "document" : anthropicDocumentParts(entry),
    ]),
  );
}

function withAnthropicPdfDocuments(fetchFn: typeof fetch): typeof fetch {
  return (input, init) => {
    if (
      typeof init?.body !== "string" ||
      !init.body.includes("application/pdf")
    )
      return fetchFn(input, init);
    return fetchFn(input, {
      ...init,
      body: JSON.stringify(
        anthropicDocumentParts(pdfJson.parse(JSON.parse(init.body))),
      ),
    });
  };
}

function catalogModels<TApi extends Api>(
  provider: Provider<TApi>,
  ids: readonly string[],
  baseUrl: string,
): Model<TApi>[] {
  return ids.map((id) => {
    const model = provider.getModels().find((candidate) => candidate.id === id);
    if (!model) throw new Error(`pi-ai does not declare ${id}`);
    return { ...model, baseUrl };
  });
}

function throughClassifierFetch(
  classifier: ProviderClassifier,
  fetchForCall: (onUnbilledResponse: () => void) => typeof fetch,
): ProviderClassifier {
  return {
    classify: async (model, context, options) => {
      const capturedAt = new Date().toISOString();
      let unbilled = false;
      const markUnbilled = () => {
        unbilled = true;
      };
      const fetchFn = fetchForCall(markUnbilled);
      // A gateway cache HIT replays a stored answer the gateway does not bill;
      // its tokens stay as evidence and its transport stays `gateway`.
      const result = await classifier.classify(model, context, {
        ...options,
        fetch: async (input, init) => {
          const response = await fetchFn(input, init);
          if (gatewayResponseInfo(response).gatewayCacheStatus === "hit")
            markUnbilled();
          return response;
        },
      });
      if (result.usage) {
        const prompt =
          result.usage.input + result.usage.cacheRead + result.usage.cacheWrite;
        const rates = costRatesFor(model.cost, prompt);
        comparisonEvidence.set(result, {
          source: "estimate",
          pricingSource: "pi_sdk",
          pricingSnapshot: {
            provider: model.provider,
            model: model.id,
            capturedAt,
            rates: {
              input: rates.input,
              output: rates.output,
              cache_read: rates.cacheRead,
              cache_write: rates.cacheWrite,
            },
          },
        });
        if (unbilled) {
          if (result.usage.cost.total !== 0 || !comparisonCosts.has(result))
            comparisonCosts.set(result, result.usage.cost.total);
          result.usage.cost = {
            input: 0,
            output: 0,
            cacheRead: 0,
            cacheWrite: 0,
            total: 0,
          };
        }
      }
      return result;
    },
  };
}

function catalogClassifierModels(
  provider: Provider,
  ids: readonly string[],
  providerId: DecisionGatewayProvider,
  baseUrl: string,
): ClassifierModel<ClassifierApi>[] {
  const models = (provider.getAllModels?.() ?? []).filter((model) =>
    isModelType(model, "classifier"),
  );
  return ids.map((id) => {
    const model = models.find((candidate) => candidate.id === id);
    if (!model) throw new Error(`pi-ai does not declare classifier ${id}`);
    return { ...model, provider: providerId, baseUrl };
  });
}

/**
 * Cubby's decision models as pi-ai classifier providers, one per AI Gateway
 * route: Workers AI System One (`typesafe/jev`, `@cf/cloudflare/clef`) and
 * OpenAI Decisions (`gpt-6-luna`, API-key route only, never ChatGPT plan).
 */
export function cubbyPiClassifierProviders(
  fetchFor: ClassifierGatewayFetchFor,
): Provider[] {
  return [
    createProvider({
      id: "workers-ai",
      name: "Cloudflare Workers AI through Cubby AI Gateway",
      auth: gatewayAuth("workers-ai"),
      models: catalogClassifierModels(
        cloudflareWorkersAIProvider(),
        workersAiDecisionModelSchema.options,
        "workers-ai",
        gatewayBaseURL("workers-ai"),
      ),
      classifiers: {
        "cloudflare-workers-ai-system-one": throughClassifierFetch(
          cloudflareWorkersAISystemOneApi(),
          (onUnbilledResponse) => fetchFor("workers-ai", onUnbilledResponse),
        ),
      },
    }),
    createProvider({
      id: "openai",
      name: "OpenAI Decisions through Cubby AI Gateway",
      auth: gatewayAuth("openai"),
      models: catalogClassifierModels(
        openaiProvider(),
        openAiDecisionModelSchema.options.map(
          (id) => getDecisionModelConfig(id).piModelId ?? id,
        ),
        "openai",
        gatewayBaseURL("openai"),
      ),
      classifiers: {
        "openai-decisions": throughClassifierFetch(
          openAIDecisionsApi(),
          (onUnbilledResponse) => fetchFor("openai", onUnbilledResponse),
        ),
      },
    }),
  ];
}

export function cubbyPiProviders(fetchFor: GatewayFetchFor): Provider[] {
  return [
    createProvider({
      id: "openai",
      name: "OpenAI through Cubby AI Gateway",
      auth: gatewayAuth("openai"),
      models: catalogModels(
        openaiProvider(),
        openAiChatModelSchema.options,
        gatewayBaseURL("openai"),
      ),
      api: throughFetch(openAIResponsesApi(), (onUnbilledResponse) =>
        withPdfInputFiles(fetchFor("openai", onUnbilledResponse)),
      ),
    }),
    createProvider({
      id: "anthropic",
      name: "Anthropic through Cubby AI Gateway",
      auth: gatewayAuth("anthropic"),
      models: catalogModels(
        anthropicProvider(),
        anthropicChatModelSchema.options,
        gatewayBaseURL("anthropic"),
      ),
      api: throughFetch(anthropicMessagesApi(), (onUnbilledResponse) =>
        withAnthropicPdfDocuments(fetchFor("anthropic", onUnbilledResponse)),
      ),
    }),
  ];
}

/**
 * The household's one funding order for frontier chat (ADR 0027): OpenAI
 * credits, then the Claude subscriber credit, then the ChatGPT plan, then paid
 * only where the caller allows it. Both credits are free and renew; OpenAI's
 * tier models list at or below Claude's, tokenize the same work into fewer
 * tokens and serve the half-price flex tier, so they answer first. Each source answers with its route's model of the
 * requested tier, and a step advances only on a funding refusal. A pinned
 * `model` (an explicit override or comparison) is never substituted: it runs
 * on its own route's sources only.
 */
function fundedChatAttempts(
  policy: { paid: boolean } & (
    | { tier: ChatTier }
    | { model: SupportedChatModel }
  ),
): readonly {
  model: SupportedChatModel;
  funding: InferenceFunding;
}[] {
  if ("model" in policy) {
    const sources: InferenceFunding[] =
      getChatModelConfig(policy.model).gatewayProvider === "anthropic"
        ? ["subscriber_credit"]
        : ["openai_credit", "subscription"];
    return [...sources, ...(policy.paid ? ["paid" as const] : [])].map(
      (funding) => ({ model: policy.model, funding }),
    );
  }
  const { openai, anthropic } = CHAT_TIER_MODELS[policy.tier];
  return [
    { model: openai, funding: "openai_credit" },
    { model: anthropic, funding: "subscriber_credit" },
    { model: openai, funding: "subscription" },
    ...(policy.paid ? [{ model: openai, funding: "paid" as const }] : []),
  ];
}

/** Why a funding attempt ended without an answer. */
export interface RefusedAttempt {
  /**
   * Cubby refused it before any provider call (a recorded credit refusal or a
   * spent window budget), so it is not a call to record.
   */
  local: boolean;
}

/**
 * Funding retries restart one generation from its input transcript. Hold every
 * event until that attempt settles, so a refused partial tool call never runs.
 * Completed prior turns and their writes remain in pi's durable transcript.
 * The requested model names the tier (`chatTierOf`), unless `pinned` keeps
 * that exact model.
 */
export function fundedCubbyPiProviders(
  fetchFor: GatewayFetchFor,
  onRefusedAttempt?: (
    message: AssistantMessage,
    attempt: RefusedAttempt,
  ) => Promise<void>,
  policy: {
    paid: boolean | (() => boolean);
    pinned?: boolean;
    planAndPaidOnly?: boolean;
    funding?: InferenceFunding;
  } = {
    paid: true,
  },
): Provider[] {
  const base = cubbyPiProviders(fetchFor);
  return base.map((provider): Provider => {
    const run = (
      model: Model<Api>,
      context: Parameters<Provider["streamSimple"]>[1],
      options: StreamOptions | undefined,
      simple: boolean,
    ) => {
      const output = createAssistantMessageEventStream();
      void (async () => {
        const requested = supportedChatModelSchema.parse(model.id);
        const tier = chatTierOf(requested);
        if (!tier && !policy.pinned)
          throw new Error(`${requested} names no chat tier`);
        const paid =
          typeof policy.paid === "function" ? policy.paid() : policy.paid;
        const attempts = fundedChatAttempts(
          tier && !policy.pinned ? { tier, paid } : { model: requested, paid },
        ).filter(
          ({ funding }) =>
            (!policy.funding || policy.funding === funding) &&
            (!policy.planAndPaidOnly ||
              funding === "subscription" ||
              funding === "paid"),
        );
        for (const [index, attempt] of attempts.entries()) {
          let refused = false;
          let local = false;
          const providers = cubbyPiProviders((route, unbilled) => {
            const fetch = fetchFor(route, unbilled, attempt.funding);
            return async (input, init) => {
              const response = await fetch(input, init);
              if (!response.ok) {
                const body = await response.clone().text();
                const refusal = classifyFundingRefusal({
                  status: response.status,
                  text: body,
                  funding: attempt.funding,
                });
                refused = refusal !== null;
                local = refusal?.local ?? false;
              }
              if (
                response.ok &&
                (attempt.funding === "subscriber_credit" ||
                  attempt.funding === "openai_credit")
              )
                unbilled?.();
              return response;
            };
          });
          const route = getChatModelConfig(attempt.model).gatewayProvider;
          const selected = providers.find(
            (candidate) => candidate.id === route,
          );
          const target = selected
            ?.getModels()
            .find((candidate) => candidate.id === attempt.model);
          if (!selected || !target)
            throw new Error(`Missing funded model ${attempt.model}`);
          const stream = simple
            ? selected.streamSimple(target, context, {
                ...options,
                maxRetries: 0,
              })
            : selected.stream(target, context, {
                ...fundingOptions(options, route),
                maxRetries: 0,
              });
          const events: AssistantMessageEvent[] = [];
          for await (const event of stream) events.push(event);
          const result = await stream.result();
          const failed = result.stopReason === "error";
          // pi exposes a late SSE quota refusal on its terminal error message.
          const quota =
            refused ||
            classifyFundingRefusal({
              text: result.errorMessage ?? "",
              funding: attempt.funding,
            }) !== null;
          if (
            attempt.funding === "subscriber_credit" ||
            attempt.funding === "openai_credit"
          )
            creditMessages.add(result);
          if (
            failed &&
            quota &&
            !options?.signal?.aborted &&
            index < attempts.length - 1
          ) {
            await onRefusedAttempt?.(result, { local });
            continue;
          }
          for (const event of events) output.push(event);
          output.end(result);
          return;
        }
      })().catch((error: unknown) => {
        // Dispatch errors occur before a provider's own terminal event exists.
        const message: AssistantMessage = {
          role: "assistant",
          content: [],
          api: model.api,
          provider: model.provider,
          model: model.id,
          timestamp: Date.now(),
          stopReason: "error",
          errorMessage: error instanceof Error ? error.message : String(error),
          usage: {
            input: 0,
            output: 0,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 0,
            cost: {
              input: 0,
              output: 0,
              cacheRead: 0,
              cacheWrite: 0,
              total: 0,
            },
          },
        };
        output.push({ type: "error", reason: "error", error: message });
        output.end(message);
      });
      return output;
    };
    return {
      ...provider,
      stream: (model, context, options) => run(model, context, options, false),
      streamSimple: (model, context, options) =>
        run(model, context, options, true),
    };
  });
}

const creditMessages = new WeakSet<object>();

/** Keep forced tool selection while translating the two provider vocabularies. */
function fundingOptions(
  options: StreamOptions | undefined,
  route: ChatGatewayProvider,
): ProviderStreamOptions {
  const parsed = z
    .looseObject({
      toolChoice: z
        .union([z.string(), z.looseObject({ name: z.string() })])
        .optional(),
      reasoningEffort: z.string().optional(),
      effort: z.string().optional(),
    })
    .parse(options ?? {});
  const { toolChoice, reasoningEffort, effort, ...common } = parsed;
  const name = typeof toolChoice === "object" ? toolChoice.name : undefined;
  const requested = effort ?? reasoningEffort;
  return route === "anthropic"
    ? {
        ...common,
        // Claude's thinking models reject a forced tool_choice (400); the
        // single respond tool still answers under "auto".
        ...(name ? { toolChoice: "auto" } : {}),
        // OpenAI's "none"/"minimal" have no Anthropic value; "low" is closest.
        effort:
          requested === "none" || requested === "minimal" ? "low" : requested,
      }
    : {
        ...common,
        ...(name ? { toolChoice: { type: "function", name } } : {}),
        reasoningEffort: reasoningEffort ?? effort,
      };
}

/** pi initializes zero counters before a provider responds. Preserve an
 * upstream failure without usage as unknown; a failed validation with
 * reported tokens remains billable. */
export function piTokenUsage(message: {
  stopReason: AssistantMessage["stopReason"];
  usage?: Pick<
    AssistantMessage["usage"],
    "input" | "output" | "cacheRead" | "cacheWrite" | "totalTokens"
  > &
    Partial<Pick<AssistantMessage["usage"], "cost">>;
}) {
  const usage = message.usage;
  const unknown =
    !usage ||
    ((message.stopReason === "error" || message.stopReason === "aborted") &&
      usage.totalTokens === 0);
  return {
    costEvidence: usage?.cost
      ? {
          standard: unknown
            ? null
            : (comparisonEvidence.get(message) ?? {
                source: "estimate" as const,
                pricingSource: "pi_sdk" as const,
              }),
          charged: unknown
            ? null
            : (comparisonEvidence.get(message) ?? {
                source: "estimate" as const,
                pricingSource: "pi_sdk" as const,
              }),
          billingReason: creditMessages.has(message)
            ? ("subscriber_credit" as const)
            : ("standard" as const),
        }
      : null,
    standardCost: unknown
      ? null
      : (comparisonCosts.get(message) ?? usage.cost?.total ?? null),
    chargedCost: unknown ? null : (usage.cost?.total ?? null),
    inputTokens: unknown ? null : usage.input,
    outputTokens: unknown ? null : usage.output,
    cacheReadTokens: unknown ? null : usage.cacheRead,
    cacheWriteTokens: unknown ? null : usage.cacheWrite,
    ...(flexMessages.has(message) ? { serviceTier: "flex" as const } : {}),
  };
}
