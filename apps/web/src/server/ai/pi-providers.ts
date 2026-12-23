import {
  AI_FUNDING_SOURCES,
  allowsFunding,
  type FundingPolicy,
  FUNDING_SOURCE_IDS,
} from "@cubby/schemas/values/ai/funding";
import {
  AI_MODELS,
  type AiModelId,
  CHAT_PROVIDERS,
  CHAT_PROVIDER_IDS,
  chatModelIds,
  type ChatGatewayProvider,
  type ChatTier,
  chatTierOf,
  type DecisionGatewayProvider,
  getChatModelConfig,
  getDecisionModelConfig,
  getChatProvider,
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
  readFundingErrorBody,
  type FundingRefusal,
} from "./funding-refusal";
import {
  creditFundingFor,
  gatewayBaseURL,
  gatewayResponseInfo,
  type InferenceFunding,
  isCreditFunding,
  LOCAL_FUNDING_REFUSAL_HEADER,
  observeStreamFailure,
} from "./gateway-request";

type ChatTransportKind = "gateway" | "chatgpt";

/**
 * Cubby's chat models as pi-ai providers, one per AI Gateway route. Both the
 * web Worker and the purchase agent build their `Models` from this, so a
 * model id, limits, and price share one declaration. The caller supplies the
 * fetch that resolves the SDK's placeholder URL and sends the request.
 */
export type GatewayFetchFor = (
  provider: ChatGatewayProvider,
  /** Marks the call unbilled: a ChatGPT plan response pi-ai must not price. */
  onUnbilledResponse?: () => void,
  funding?: InferenceFunding,
  /** Reports which transport selected itself for this fetch attempt. */
  onTransport?: (transport: ChatTransportKind) => void,
) => typeof fetch;

export type ClassifierGatewayFetchFor = (
  provider: DecisionGatewayProvider,
  /** Marks the call unbilled: e.g. a gateway cache HIT pi-ai must not price. */
  onUnbilledResponse?: () => void,
) => typeof fetch;

type DynamicFundingPolicy =
  | FundingPolicy
  | undefined
  | (() => FundingPolicy | undefined);

/** Explicit discriminated policy governing chat model selection and funding. */
export type ChatRoutingPolicy =
  | {
      mode: "direct";
      /** Explicit direct funding; omitted selects implicit plan/paid or route credit. */
      funding?: InferenceFunding;
    }
  | {
      mode: "pinned";
      /** Allowed funding sources, evaluated once per generation when dynamic. */
      funding?: DynamicFundingPolicy;
      /** Truncate parallel tool calls on serial-tool protocols (Gemini) to the first call. */
      singleToolCall?: boolean;
    }
  | {
      mode: "tier";
      /** Allowed funding sources, evaluated once per generation when dynamic. */
      funding?: DynamicFundingPolicy;
      /** Truncate parallel tool calls on serial-tool protocols (Gemini) to the first call. */
      singleToolCall?: boolean;
    };

/** Authoritative outcome recorded for one chat model attempt. */
export interface ChatAttemptOutcome {
  route: ChatGatewayProvider;
  model: SupportedChatModel;
  funding: InferenceFunding | null;
  status: number | null;
  /**
   * Authoritative funding refusal verdict, or null when the attempt succeeded
   * or failed for any non-funding reason (preventing downstream SDK text
   * reclassification of 500/401 responses that contain quota prose).
   */
  refusal: FundingRefusal | null;
}

export type ChatRefusedAttemptHandler = (
  message: AssistantMessage,
  outcome: ChatAttemptOutcome,
) => Promise<void>;

interface CubbyChatProviderOptions {
  policy?: ChatRoutingPolicy;
  onRefusedAttempt?: ChatRefusedAttemptHandler;
}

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

interface MessageAccounting {
  standardEvidence?: AiCostEvidence["standard"];
  comparisonCost?: number;
  flex?: boolean;
  attempt?: ChatAttemptOutcome;
}

/** Single merged accounting & attempt-outcome side table per message/result object. */
const messageAccounting = new WeakMap<object, MessageAccounting>();

function accountingEntry(target: object): MessageAccounting {
  let entry = messageAccounting.get(target);
  if (!entry) {
    entry = {};
    messageAccounting.set(target, entry);
  }
  return entry;
}

function recordAttemptOutcome(
  target: object,
  outcome: ChatAttemptOutcome,
): void {
  accountingEntry(target).attempt = outcome;
}

export const chatAttemptOutcome = (
  message: object,
): ChatAttemptOutcome | undefined => messageAccounting.get(message)?.attempt;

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
  {
    unbilled,
    tier = 1,
    flex = false,
  }: { unbilled: boolean; tier?: number; flex?: boolean },
) {
  const entry = accountingEntry(target);
  const prompt = usage.input + usage.cacheRead + usage.cacheWrite;
  const rates = costRatesFor(model.cost, prompt);
  entry.standardEvidence = {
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
  };
  if (flex) entry.flex = true;
  if (unbilled) {
    if (usage.cost.total !== 0 || entry.comparisonCost === undefined)
      entry.comparisonCost = usage.cost.total;
    usage.cost = { ...ZERO_COST };
  }
}

/** Provider-neutral controls for a structured chat answer. */
export type StructuredChatOptions = ProviderStreamOptions & {
  maxTokens: number;
  structured: { toolName: string; effort?: OpenAiEffort };
};

export type FundedStreamOptions = StreamOptions &
  Partial<Pick<StructuredChatOptions, "structured">> & {
    requiresHostedSearch?: true;
  };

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
 * Standard token cost declared in pi-ai's local SDK catalog for models whose
 * runtime pricing uses `pi_sdk` (chat models and OpenAI Decisions). Returns
 * `null` for models priced by `models.dev` or absent from the SDK catalog.
 */
export function getPiModelStandardCost(
  modelId: AiModelId,
): Model<Api>["cost"] | null {
  const declaration = AI_MODELS[modelId];
  if (declaration.role === "chat") {
    const adapter =
      chatAdapters[getChatProvider(declaration.gatewayProvider).protocol];
    return (
      adapter
        .catalog()
        .getModels()
        .find((candidate) => candidate.id === modelId)?.cost ?? null
    );
  }
  if (
    declaration.role === "decision" &&
    declaration.gatewayProvider === "openai"
  ) {
    const piModelId: string =
      "piModelId" in declaration ? declaration.piModelId : modelId;
    const match = (openaiProvider().getAllModels?.() ?? []).find(
      (candidate) =>
        isModelType(candidate, "classifier") && candidate.id === piModelId,
    );
    return match?.cost ?? null;
  }
  return null;
}

/**
 * Cubby's decision models as pi-ai classifier providers, one per AI Gateway
 * route: Workers AI System One (`DECISION_MODEL`, `VISION_DECISION_MODEL`,
 * `FAST_VISION_DECISION_MODEL`) and OpenAI Decisions (`FAST_MODEL`, API-key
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

interface ChatAdapterConfig {
  catalog: () => Provider;
  streams: () => ProviderStreams;
  structuredOptions: (
    options: StructuredChatOptions["structured"],
  ) => ProviderStreamOptions;
  path?: string;
  hostedSearch?: false;
  serialToolCalls?: boolean;
  prepareFetch?: (fetch: typeof globalThis.fetch) => typeof globalThis.fetch;
}

const chatAdapters: Record<
  ReturnType<typeof getChatProvider>["protocol"],
  ChatAdapterConfig
> = {
  responses: {
    catalog: openaiProvider,
    streams: openAIResponsesApi,
    structuredOptions: ({ toolName, effort }) => ({
      toolChoice: { type: "function", name: toolName },
      reasoningEffort: effort,
    }),
    prepareFetch: withPdfInputFiles,
  },
  messages: {
    catalog: anthropicProvider,
    streams: anthropicMessagesApi,
    // Claude rejects a forced tool choice while thinking.
    structuredOptions: ({ effort }) => ({
      toolChoice: "auto",
      thinkingEnabled: true,
      effort: effort === "none" || effort === "minimal" ? "low" : effort,
    }),
    prepareFetch: withAnthropicPdfDocuments,
  },
  "generate-content": {
    catalog: googleProvider,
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
    hostedSearch: false,
    serialToolCalls: true,
  },
};

interface RouteCatalog {
  route: ChatGatewayProvider;
  declaration: ReturnType<typeof getChatProvider>;
  adapter: ChatAdapterConfig;
  defaultFunding: InferenceFunding | undefined;
  streams: ProviderStreams;
  models: Model<Api>[];
  modelById: Map<string, Model<Api>>;
}

function buildRouteCatalog(route: ChatGatewayProvider): RouteCatalog {
  const declaration = getChatProvider(route);
  const adapter = chatAdapters[declaration.protocol];
  const defaultFunding = declaration.paidEndpoint
    ? undefined
    : creditFundingFor(route);
  if (!declaration.paidEndpoint && !defaultFunding)
    throw new Error(`No funding source registered for ${route}`);
  const models = catalogModels(
    adapter.catalog(),
    chatModelIds(route),
    gatewayBaseURL(route) + (adapter.path ?? ""),
  ).map((model) => ({ ...model, provider: route }));
  return {
    route,
    declaration,
    adapter,
    defaultFunding,
    streams: adapter.streams(),
    models,
    modelById: new Map(models.map((model) => [model.id, model])),
  };
}

function directFundingForRoute(
  routeBase: RouteCatalog,
  explicitFunding: InferenceFunding | undefined,
): InferenceFunding | undefined {
  if (explicitFunding === undefined) return routeBase.defaultFunding;
  if (explicitFunding === "subscription") {
    if (routeBase.route !== "openai")
      throw new Error(
        `Subscription funding is not supported on ${routeBase.route}`,
      );
    return explicitFunding;
  }
  if (explicitFunding === "paid") {
    if (!routeBase.declaration.paidEndpoint)
      throw new Error(`Paid funding is not supported on ${routeBase.route}`);
    return explicitFunding;
  }
  const routeCredit = creditFundingFor(routeBase.route);
  if (routeCredit !== explicitFunding)
    throw new Error(
      `Funding ${explicitFunding} is not supported on ${routeBase.route}`,
    );
  return explicitFunding;
}

/**
 * Each funding source answers with its model of the requested tier, in
 * AI_FUNDING_SOURCES order. A pinned model runs on its own provider's sources.
 */
function fundedChatAttempts(requested: SupportedChatModel, tier?: ChatTier) {
  const pinned =
    tier === undefined
      ? getChatModelConfig(requested).gatewayProvider
      : undefined;
  return FUNDING_SOURCE_IDS.flatMap((id) => {
    const source = AI_FUNDING_SOURCES[id];
    const provider =
      "provider" in source
        ? source.provider
        : id === "paid"
          ? (pinned ?? "openai")
          : "openai";
    if (pinned && pinned !== provider) return [];
    if (id === "paid" && !getChatProvider(provider).paidEndpoint) return [];
    return [
      {
        provider,
        model:
          tier === undefined
            ? requested
            : CHAT_PROVIDERS[provider].models[tier],
        funding: source.funding,
      },
    ];
  });
}

type AttemptWireVerdict =
  | { kind: "http"; status: number; text: string; local: boolean }
  | { kind: "sse"; status: number; text: string }
  | { kind: "transport"; status: null }
  | { kind: "ok"; status: number };

function normalizeAssistantMessage(
  message: AssistantMessage,
  model: Model<Api>,
  capturedAt: string,
  unbilled: boolean,
): void {
  // Agent turns cannot execute partial tool calls. Rust extraction bypasses
  // pi-ai and retains incomplete roots for its own truncation recovery.
  if (message.rawStopReason?.split(".", 1)[0] === "incomplete") {
    message.stopReason = "error";
    message.errorMessage ??= `Response incomplete: ${message.rawStopReason}`;
  }
  const prompt =
    message.usage.input + message.usage.cacheRead + message.usage.cacheWrite;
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
  recordUsageEvidence(message, model, message.usage, capturedAt, {
    unbilled,
    tier: flex ? FLEX_RATE_MULTIPLIER : 1,
    flex,
  });
}

function syntheticDispatchError(
  model: Model<Api>,
  error: unknown,
): AssistantMessage {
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
      cost: { ...ZERO_COST },
    },
  };
  const parsedModel = supportedChatModelSchema.safeParse(model.id);
  if (parsedModel.success) {
    const config = getChatModelConfig(parsedModel.data);
    recordAttemptOutcome(message, {
      route: config.gatewayProvider,
      model: parsedModel.data,
      funding: null,
      status: null,
      refusal: null,
    });
  }
  return message;
}

/**
 * Builds Cubby's chat provider collection once (one base catalog per route)
 * and routes every generation through a single chat executor driven by
 * {@link ChatRoutingPolicy}:
 * - `direct`: preserves SDK retries and live streaming on the requested route
 *   (implicit plan/paid on OpenAI, own credit on credit-only routes, or explicit funding)
 * - `pinned` / `tier`: evaluates dynamic funding once per generation, walks
 *   {@link AI_FUNDING_SOURCES} in order without SDK retries, stages events
 *   until settled, enforces single-tool truncation when requested, and records
 *   authoritative {@link ChatAttemptOutcome} verdicts on every attempt.
 */
export function cubbyPiProviders(
  fetchFor: GatewayFetchFor,
  options: CubbyChatProviderOptions = {},
): Provider[] {
  const policy: ChatRoutingPolicy = options.policy ?? { mode: "direct" };
  const onRefusedAttempt = options.onRefusedAttempt;
  const catalogByRoute = Object.fromEntries(
    CHAT_PROVIDER_IDS.map((route) => [route, buildRouteCatalog(route)]),
  ) as Record<ChatGatewayProvider, RouteCatalog>;

  const startAttemptStream = (
    routeBase: RouteCatalog,
    targetModel: Model<Api>,
    attemptFunding: InferenceFunding | undefined,
    context: Parameters<Provider["streamSimple"]>[1],
    callOptions: FundedStreamOptions | undefined,
    simple: boolean,
    overrideMaxRetries?: number,
  ) => {
    const targetModelId = supportedChatModelSchema.parse(targetModel.id);
    const capturedAt = new Date().toISOString();
    let setupUnbilled = false;
    let inCall = false;
    let unbilled = false;
    let lastTransport: ChatTransportKind | undefined;
    let wireVerdict: AttemptWireVerdict | undefined;

    const markUnbilled = () => {
      if (!inCall) setupUnbilled = true;
      unbilled = true;
    };
    const rawFetch = fetchFor(
      routeBase.route,
      markUnbilled,
      attemptFunding,
      (transport) => {
        lastTransport = transport;
      },
    );
    const observedFetch: typeof globalThis.fetch = async (input, init) => {
      inCall = true;
      unbilled = setupUnbilled;
      lastTransport = undefined;
      wireVerdict = undefined;
      let response: Response;
      try {
        response = await rawFetch(input, init);
      } catch (error) {
        wireVerdict = { kind: "transport", status: null };
        throw error;
      }
      if (gatewayResponseInfo(response).gatewayCacheStatus === "hit")
        unbilled = true;
      if (!response.ok) {
        wireVerdict = {
          kind: "http",
          status: response.status,
          text: await readFundingErrorBody(response),
          local: response.headers.get(LOCAL_FUNDING_REFUSAL_HEADER) === "1",
        };
        return response;
      }
      if (isCreditFunding(attemptFunding)) unbilled = true;
      wireVerdict = { kind: "ok", status: response.status };
      return observeStreamFailure(response, ({ body }) => {
        wireVerdict = {
          kind: "sse",
          status: response.status,
          text: body,
        };
      });
    };
    const fetch =
      routeBase.adapter.prepareFetch?.(observedFetch) ?? observedFetch;

    const resolveOutcome = (message: AssistantMessage): ChatAttemptOutcome => {
      const resolvedFunding: InferenceFunding | null =
        attemptFunding ??
        (lastTransport === "chatgpt"
          ? "subscription"
          : routeBase.declaration.paidEndpoint
            ? "paid"
            : (routeBase.defaultFunding ?? null));
      const failed =
        message.stopReason === "error" &&
        message.rawStopReason?.split(".", 1)[0] !== "incomplete" &&
        !callOptions?.signal?.aborted;
      const wireFailure =
        wireVerdict?.kind === "http"
          ? wireVerdict
          : wireVerdict?.kind === "sse"
            ? { text: wireVerdict.text }
            : { text: message.errorMessage ?? "" };
      const refusal =
        failed && resolvedFunding && wireVerdict?.kind !== "transport"
          ? classifyFundingRefusal({ ...wireFailure, funding: resolvedFunding })
          : null;
      return {
        route: routeBase.route,
        model: targetModelId,
        funding: resolvedFunding,
        status: wireVerdict?.status ?? null,
        refusal,
      };
    };

    const {
      structured,
      requiresHostedSearch: _requiresHostedSearch,
      ...common
    } = callOptions ?? {};
    const retryOverride =
      overrideMaxRetries !== undefined
        ? { maxRetries: overrideMaxRetries }
        : {};
    const source = simple
      ? routeBase.streams.streamSimple(targetModel, context, {
          ...common,
          ...retryOverride,
          fetch,
        })
      : routeBase.streams.stream(targetModel, context, {
          ...common,
          ...(structured && routeBase.adapter.structuredOptions(structured)),
          ...retryOverride,
          fetch,
        });

    return {
      source,
      finalizePartial: (message: AssistantMessage) => {
        normalizeAssistantMessage(message, targetModel, capturedAt, unbilled);
      },
      finalizeTerminal: (message: AssistantMessage): ChatAttemptOutcome => {
        normalizeAssistantMessage(message, targetModel, capturedAt, unbilled);
        const outcome = chatAttemptOutcome(message) ?? resolveOutcome(message);
        recordAttemptOutcome(message, outcome);
        return outcome;
      },
    };
  };

  const executeGeneration = (
    routeBase: RouteCatalog,
    model: Model<Api>,
    context: Parameters<Provider["streamSimple"]>[1],
    callOptions: FundedStreamOptions | undefined,
    simple: boolean,
  ): AssistantMessageEventStream => {
    const output = createAssistantMessageEventStream();

    void (async () => {
      const direct = policy.mode === "direct";
      const requested = supportedChatModelSchema.parse(model.id);
      const tier = policy.mode === "tier" ? chatTierOf(requested) : undefined;
      if (policy.mode === "tier" && !tier)
        throw new Error(`${requested} names no chat tier`);
      const selectedFunding =
        typeof policy.funding === "function"
          ? policy.funding()
          : policy.funding;
      const attempts = direct
        ? [
            {
              provider: routeBase.route,
              model: requested,
              funding: directFundingForRoute(routeBase, policy.funding),
            },
          ]
        : fundedChatAttempts(requested, tier).filter(
            ({ funding, provider }) =>
              allowsFunding(selectedFunding, funding) &&
              (!callOptions?.requiresHostedSearch ||
                catalogByRoute[provider].adapter.hostedSearch !== false),
          );
      if (!attempts.length)
        throw new Error(`No eligible funding source for ${requested}`);

      for (const [index, candidate] of attempts.entries()) {
        const candidateRoute = catalogByRoute[candidate.provider];
        const target = direct
          ? model
          : candidateRoute.modelById.get(candidate.model);
        if (!target) throw new Error(`Missing funded model ${candidate.model}`);
        const attempt = startAttemptStream(
          candidateRoute,
          target,
          candidate.funding,
          context,
          callOptions,
          simple,
          direct ? undefined : 0,
        );
        const events: AssistantMessageEvent[] = [];
        for await (const event of attempt.source) {
          const message =
            event.type === "done"
              ? event.message
              : event.type === "error"
                ? event.error
                : event.partial;
          if (direct && (event.type === "done" || event.type === "error"))
            attempt.finalizeTerminal(message);
          else attempt.finalizePartial(message);
          const normalized: AssistantMessageEvent =
            event.type === "done" && message.stopReason === "error"
              ? { type: "error", reason: "error", error: message }
              : event;
          if (direct) output.push(normalized);
          else events.push(normalized);
        }
        const result = await attempt.source.result();
        const outcome = attempt.finalizeTerminal(result);
        if (
          outcome.refusal &&
          !callOptions?.signal?.aborted &&
          index < attempts.length - 1
        ) {
          await onRefusedAttempt?.(result, outcome);
          continue;
        }

        // Gemini may emit parallel calls. The coordinator needs a new turn
        // after its first call so a terminating tool can park immediately.
        let end = Infinity;
        if (
          result.stopReason !== "error" &&
          candidateRoute.adapter.serialToolCalls &&
          policy.mode !== "direct" &&
          policy.singleToolCall
        ) {
          const first = result.content.findIndex(
            (part) => part.type === "toolCall",
          );
          const second = result.content.findIndex(
            (part, partIndex) => partIndex > first && part.type === "toolCall",
          );
          if (second !== -1) {
            end = second;
            result.content.length = end;
          }
        }
        for (const event of events) {
          if ("contentIndex" in event && event.contentIndex >= end) continue;
          if (event.type === "done")
            recordAttemptOutcome(event.message, outcome);
          if (event.type === "error")
            recordAttemptOutcome(event.error, outcome);
          output.push(event);
        }
        output.end(result);
        return;
      }
    })().catch((error: unknown) => {
      // Dispatch errors occur before a provider's own terminal event exists.
      const message = syntheticDispatchError(model, error);
      output.push({ type: "error", reason: "error", error: message });
      output.end(message);
    });
    return output;
  };

  return CHAT_PROVIDER_IDS.map((route) => {
    const routeBase = catalogByRoute[route];
    return createProvider({
      id: route,
      name: `${routeBase.declaration.name} through Cubby AI Gateway`,
      auth: gatewayAuth(route),
      models: routeBase.models,
      api: {
        stream: (model, context, callOptions) =>
          executeGeneration(routeBase, model, context, callOptions, false),
        streamSimple: (model, context, callOptions) =>
          executeGeneration(routeBase, model, context, callOptions, true),
      },
    });
  });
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
  const accounting = messageAccounting.get(message);
  const unknown =
    !usage ||
    ((message.stopReason === "error" || message.stopReason === "aborted") &&
      usage.totalTokens === 0);
  const standardEvidence = accounting?.standardEvidence ?? {
    source: "estimate" as const,
    pricingSource: "pi_sdk" as const,
  };
  return {
    costEvidence: usage?.cost
      ? {
          standard: unknown ? null : standardEvidence,
          charged: unknown ? null : standardEvidence,
          billingReason: isCreditFunding(
            accounting?.attempt?.funding ?? undefined,
          )
            ? ("subscriber_credit" as const)
            : ("standard" as const),
        }
      : null,
    standardCost: unknown
      ? null
      : (accounting?.comparisonCost ?? usage.cost?.total ?? null),
    chargedCost: unknown ? null : (usage.cost?.total ?? null),
    inputTokens: unknown ? null : usage.input,
    outputTokens: unknown ? null : usage.output,
    cacheReadTokens: unknown ? null : usage.cacheRead,
    cacheWriteTokens: unknown ? null : usage.cacheWrite,
    ...(accounting?.flex ? { serviceTier: "flex" as const } : {}),
  };
}
