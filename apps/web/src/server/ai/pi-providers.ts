import {
  AI_FUNDING_SOURCES,
  allowsFunding,
  type FundingPolicy,
  FUNDING_SOURCE_IDS,
} from "@cubby/schemas/values/ai/funding";
import {
  anthropicChatModelSchema,
  CHAT_TIER_MODELS,
  type ChatGatewayProvider,
  type ChatTier,
  chatTierOf,
  type DecisionGatewayProvider,
  getChatModelConfig,
  getDecisionModelConfig,
  geminiChatModelSchema,
  openAiChatModelSchema,
  openAiDecisionModelSchema,
  supportedChatModelSchema,
  type SupportedChatModel,
  type OpenAiEffort,
  workersAiDecisionModelSchema,
} from "@cubby/schemas/values/ai/models";
import {
  FLEX_RATE_MULTIPLIER,
  type AiCostEvidence,
} from "@cubby/schemas/values/ai/pricing";
import { recordKeys } from "@cubby/schemas/values/record";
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
import { anthropicMessagesApi } from "@earendil-works/pi-ai/api/anthropic-messages.lazy";
import { cloudflareWorkersAISystemOneApi } from "@earendil-works/pi-ai/api/cloudflare-workers-ai-system-one.lazy";
import { googleGenerativeAIApi } from "@earendil-works/pi-ai/api/google-generative-ai.lazy";
import { openAIDecisionsApi } from "@earendil-works/pi-ai/api/openai-decisions.lazy";
import { openAIResponsesApi } from "@earendil-works/pi-ai/api/openai-responses.lazy";
import { anthropicProvider } from "@earendil-works/pi-ai/providers/anthropic";
import { cloudflareWorkersAIProvider } from "@earendil-works/pi-ai/providers/cloudflare-workers-ai";
import { googleProvider } from "@earendil-works/pi-ai/providers/google";
import { openaiProvider } from "@earendil-works/pi-ai/providers/openai";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";
import { z } from "zod";

import {
  classifyFundingRefusal,
  type FundingFailure,
  type FundingRefusal,
} from "./funding-refusal";
import {
  creditFundingFor,
  gatewayBaseURL,
  gatewayResponseInfo,
  type InferenceFunding,
  isCreditFunding,
  observeStreamFailure,
} from "./gateway-request";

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

const ZERO_COST = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  total: 0,
};

/** Wrap a gateway fetch so cache HIT responses zero billed cost while keeping tokens as evidence. */
function observeUnbilledFetch(
  fetchForCall: (onUnbilledResponse: () => void) => typeof fetch,
) {
  let unbilled = false;
  const markUnbilled = () => {
    unbilled = true;
  };
  const fetchFn = fetchForCall(markUnbilled);
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const response = await fetchFn(input, init);
    if (gatewayResponseInfo(response).gatewayCacheStatus === "hit")
      markUnbilled();
    return response;
  };
  return { fetch, isUnbilled: () => unbilled };
}

function recordUsageEvidence(
  target: object,
  model: { provider: string; id: string; cost: Model<Api>["cost"] },
  usage: AssistantMessage["usage"],
  capturedAt: string,
  { unbilled, tier = 1 }: { unbilled: boolean; tier?: number },
) {
  const prompt = usage.input + usage.cacheRead + usage.cacheWrite;
  const rates = costRatesFor(model.cost, prompt);
  comparisonEvidence.set(target, {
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
    if (usage.cost.total !== 0 || !comparisonCosts.has(target))
      comparisonCosts.set(target, usage.cost.total);
    usage.cost = { ...ZERO_COST };
  }
}

/** Provider-neutral controls for a structured chat answer. */
export type StructuredChatOptions = ProviderStreamOptions & {
  maxTokens: number;
  structured: { toolName: string; effort?: OpenAiEffort };
};

function throughFetch(
  streams: ProviderStreams,
  fetchForCall: (onUnbilledResponse: () => void) => typeof fetch,
  structuredOptions: (
    options: StructuredChatOptions["structured"],
  ) => ProviderStreamOptions,
): ProviderStreams {
  const run = (
    start: (fetchFn: typeof fetch) => AssistantMessageEventStream,
    model: Model<Api>,
  ) => {
    const capturedAt = new Date().toISOString();
    const { fetch, isUnbilled } = observeUnbilledFetch(fetchForCall);
    const source = start(fetch);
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
      recordUsageEvidence(message, model, message.usage, capturedAt, {
        unbilled: isUnbilled(),
        tier: flex ? FLEX_RATE_MULTIPLIER : 1,
      });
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
    stream: (
      model,
      context,
      options?: StreamOptions &
        Partial<Pick<StructuredChatOptions, "structured">>,
    ) => {
      const { structured, ...common } = options ?? {};
      const selected = structured && structuredOptions(structured);
      return run(
        (fetch) =>
          streams.stream(model, context, { ...common, ...selected, fetch }),
        model,
      );
    },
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
      const { fetch, isUnbilled } = observeUnbilledFetch(fetchForCall);
      const result = await classifier.classify(model, context, {
        ...options,
        fetch,
      });
      if (result.usage) {
        recordUsageEvidence(result, model, result.usage, capturedAt, {
          unbilled: isUnbilled(),
        });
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
 * route: Workers AI System One (`typesafe/jev`, `@cf/cloudflare/clef`,
 * `@cf/cloudflare/clef-flash`) and OpenAI Decisions (`gpt-6-luna`, API-key
 * route only, never ChatGPT plan).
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

const chatAdapters: Record<
  ChatGatewayProvider,
  {
    name: string;
    catalog: () => Provider;
    modelIds: readonly string[];
    streams: () => ProviderStreams;
    structuredOptions: (
      options: StructuredChatOptions["structured"],
    ) => ProviderStreamOptions;
    path?: string;
    creditOnly?: boolean;
    hostedSearch?: false;
    serialToolCalls?: boolean;
    prepareFetch?: (fetch: typeof globalThis.fetch) => typeof globalThis.fetch;
  }
> = {
  openai: {
    name: "OpenAI",
    catalog: openaiProvider,
    modelIds: openAiChatModelSchema.options,
    streams: openAIResponsesApi,
    structuredOptions: ({ toolName, effort }) => ({
      toolChoice: { type: "function", name: toolName },
      reasoningEffort: effort,
    }),
    prepareFetch: withPdfInputFiles,
  },
  anthropic: {
    name: "Anthropic",
    catalog: anthropicProvider,
    modelIds: anthropicChatModelSchema.options,
    streams: anthropicMessagesApi,
    // Claude rejects a forced tool choice while thinking.
    structuredOptions: ({ effort }) => ({
      toolChoice: "auto",
      thinkingEnabled: true,
      effort: effort === "none" || effort === "minimal" ? "low" : effort,
    }),
    prepareFetch: withAnthropicPdfDocuments,
  },
  "google-ai-studio": {
    name: "Gemini",
    catalog: googleProvider,
    modelIds: geminiChatModelSchema.options,
    streams: googleGenerativeAIApi,
    structuredOptions: ({ effort }) => ({
      toolChoice: "any",
      thinking: {
        enabled: true,
        level:
          effort === "medium"
            ? "medium"
            : effort === "high" || effort === "xhigh" || effort === "max"
              ? "high"
              : "low",
      },
    }),
    path: "/v1beta",
    creditOnly: true,
    hostedSearch: false,
    serialToolCalls: true,
  },
};

function cubbyPiProvider(
  route: ChatGatewayProvider,
  fetchFor: GatewayFetchFor,
): Provider {
  const adapter = chatAdapters[route];
  return createProvider({
    id: route,
    name: `${adapter.name} through Cubby AI Gateway`,
    auth: gatewayAuth(route),
    models: catalogModels(
      adapter.catalog(),
      adapter.modelIds,
      gatewayBaseURL(route) + (adapter.path ?? ""),
    ).map((model) => ({ ...model, provider: route })),
    api: throughFetch(
      adapter.streams(),
      (unbilled) => {
        const funding = adapter.creditOnly
          ? creditFundingFor(route)
          : undefined;
        const fetch = fetchFor(route, unbilled, funding);
        return adapter.prepareFetch?.(fetch) ?? fetch;
      },
      adapter.structuredOptions,
    ),
  });
}

export function cubbyPiProviders(fetchFor: GatewayFetchFor): Provider[] {
  return recordKeys(chatAdapters).map((route) =>
    cubbyPiProvider(route, fetchFor),
  );
}

/**
 * Each funding source answers with its model of the requested tier, in
 * AI_FUNDING_SOURCES order. A pinned model runs on its own provider's sources.
 */
function fundedChatAttempts(
  policy: { tier: ChatTier } | { model: SupportedChatModel },
): readonly {
  model: SupportedChatModel;
  funding: InferenceFunding;
}[] {
  if ("model" in policy) {
    const route = getChatModelConfig(policy.model).gatewayProvider;
    const credit = creditFundingFor(route);
    if (!credit) throw new Error(`Missing credit route for ${policy.model}`);
    const sources: InferenceFunding[] = [credit];
    if (route === "openai") sources.push("subscription");
    if (!chatAdapters[route].creditOnly) sources.push("paid");
    return sources.map((funding) => ({ model: policy.model, funding }));
  }
  const models = CHAT_TIER_MODELS[policy.tier];
  return FUNDING_SOURCE_IDS.map((id) => {
    const source = AI_FUNDING_SOURCES[id];
    return {
      model: models["provider" in source ? source.provider : "openai"],
      funding: source.funding,
    };
  });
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
export type FundedStreamOptions = StreamOptions & {
  requiresHostedSearch?: true;
};

export function fundedCubbyPiProviders(
  fetchFor: GatewayFetchFor,
  onRefusedAttempt?: (
    message: AssistantMessage,
    attempt: RefusedAttempt,
  ) => Promise<void>,
  policy: {
    funding?: FundingPolicy | (() => FundingPolicy | undefined);
    pinned?: boolean;
    singleToolCall?: boolean;
  } = {},
): Provider[] {
  const base = cubbyPiProviders(fetchFor);
  return base.map((provider): Provider => {
    const run = (
      model: Model<Api>,
      context: Parameters<Provider["streamSimple"]>[1],
      options: FundedStreamOptions | undefined,
      simple: boolean,
    ) => {
      const output = createAssistantMessageEventStream();
      void (async () => {
        const requested = supportedChatModelSchema.parse(model.id);
        const tier = chatTierOf(requested);
        if (!tier && !policy.pinned)
          throw new Error(`${requested} names no chat tier`);
        const selectedFunding =
          typeof policy.funding === "function"
            ? policy.funding()
            : policy.funding;
        const attempts = fundedChatAttempts(
          tier && !policy.pinned ? { tier } : { model: requested },
        ).filter(
          ({ funding, model }) =>
            allowsFunding(selectedFunding, funding) &&
            (!options?.requiresHostedSearch ||
              chatAdapters[getChatModelConfig(model).gatewayProvider]
                .hostedSearch !== false),
        );
        if (!attempts.length)
          throw new Error(`No eligible funding source for ${requested}`);
        for (const [index, attempt] of attempts.entries()) {
          let wireFailure: Omit<FundingFailure, "funding"> | undefined;
          const route = getChatModelConfig(attempt.model).gatewayProvider;
          const selected = cubbyPiProvider(route, (provider, unbilled) => {
            const fetch = fetchFor(provider, unbilled, attempt.funding);
            return async (input, init) => {
              const response = await fetch(input, init);
              if (!response.ok) {
                wireFailure = {
                  status: response.status,
                  text: await response.clone().text(),
                };
                return response;
              }
              if (isCreditFunding(attempt.funding)) unbilled?.();
              if (attempt.funding !== "subscription") return response;
              // Pi can lose the error code from a named plan SSE event.
              return observeStreamFailure(response, ({ body }) => {
                wireFailure = { text: body };
              });
            };
          });
          const target = selected
            .getModels()
            .find((candidate) => candidate.id === attempt.model);
          if (!target) throw new Error(`Missing funded model ${attempt.model}`);
          const stream = (simple ? selected.streamSimple : selected.stream)(
            target,
            context,
            { ...options, maxRetries: 0 },
          );
          const events: AssistantMessageEvent[] = [];
          for await (const event of stream) events.push(event);
          const result = await stream.result();
          const failed = result.stopReason === "error";
          // An HTTP error's status is authoritative. Only use the SDK's error
          // text when the transport did not observe a wire error.
          const refusal =
            failed &&
            classifyFundingRefusal({
              funding: attempt.funding,
              ...(wireFailure ?? { text: result.errorMessage ?? "" }),
            });
          if (isCreditFunding(attempt.funding)) creditMessages.add(result);
          if (
            refusal &&
            !options?.signal?.aborted &&
            index < attempts.length - 1
          ) {
            await onRefusedAttempt?.(result, { local: refusal.local });
            continue;
          }
          if (refusal) exhaustedMessages.set(result, refusal);
          // Gemini may emit parallel calls. The coordinator needs a new turn
          // after its first call so a terminating tool can park immediately.
          let end = Infinity;
          if (
            !failed &&
            chatAdapters[route].serialToolCalls &&
            policy.singleToolCall
          ) {
            const first = result.content.findIndex(
              (part) => part.type === "toolCall",
            );
            const second = result.content.findIndex(
              (part, index) => index > first && part.type === "toolCall",
            );
            if (second !== -1) {
              end = second;
              result.content.length = end;
            }
          }
          for (const event of events) {
            if ("contentIndex" in event && event.contentIndex >= end) continue;
            output.push(event);
          }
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
const exhaustedMessages = new WeakMap<object, FundingRefusal>();

/** Only explicit funding refusals can release a reserved public search. */
export const exhaustedFunding = (message: object) =>
  exhaustedMessages.has(message);

export const locallyRefusedFunding = (message: object) =>
  exhaustedMessages.get(message)?.local === true;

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
