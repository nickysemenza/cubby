import { z } from "zod";

import { recordKeys } from "../record";

/**
 * Cubby's AI model declarations: every model id a feature, usage row, agent,
 * or tool can name, with what each runtime needs to route it. Pure data with
 * no Worker, WASM, or pi-ai import, so tooling and schemas can derive from it.
 * The runtime pricing client reads prices from the live catalog by each row's
 * `catalogProvider` and id; `listCost` covers a row the catalog does not price.
 *
 * This is the only file that spells a model id. Everything else, tests
 * included, names the job (`FAST_MODEL`, `VISION_DECISION_MODEL`), so an
 * upgrade changes this file. `cubby/no-model-id-literal` enforces it.
 */

export const chatTierSchema = z.enum(["fast", "standard", "quality"]);
export type ChatTier = z.infer<typeof chatTierSchema>;

interface ChatProviderDeclaration {
  name: string;
  protocol: "responses" | "messages" | "generate-content";
  models: Readonly<Record<ChatTier, string>>;
  catalogProvider?: string;
}

/**
 * Register a chat provider and its Pi catalog model IDs here. Credits are funding sources.
 *
 * Replacing a tier's model also adds a `retired` row to {@link AI_MODELS} for
 * the old id, with every tier it served. Usage rows keep the old id, and
 * without the row their tier reads "unknown".
 */
export const CHAT_PROVIDERS = {
  openai: {
    name: "OpenAI",
    protocol: "responses",
    models: {
      fast: "gpt-6-luna",
      standard: "gpt-6.1-terra",
      quality: "gpt-6.2-sol",
    },
  },
  anthropic: {
    name: "Anthropic",
    protocol: "messages",
    models: {
      fast: "claude-haiku-5-5",
      standard: "claude-sonnet-5-6",
      quality: "claude-sonnet-5-6",
    },
  },
  "google-ai-studio": {
    name: "Gemini",
    protocol: "generate-content",
    catalogProvider: "google",
    models: {
      fast: "gemini-4-hydrogen",
      standard: "gemini-4-neon",
      quality: "gemini-4-carbon",
    },
  },
} as const satisfies Record<string, ChatProviderDeclaration>;

export const CHAT_PROVIDER_IDS = recordKeys(CHAT_PROVIDERS);
export type ChatGatewayProvider = keyof typeof CHAT_PROVIDERS;

export function isChatGatewayProvider(
  route: string,
): route is ChatGatewayProvider {
  return Object.hasOwn(CHAT_PROVIDERS, route);
}

/** The vendor a usage row is billed to. */
export type AiProvider = ChatGatewayProvider | "typesafe" | "cloudflare";

export const gatewayProviderSchema = z.enum([
  ...CHAT_PROVIDER_IDS,
  "workers-ai",
]);
export type GatewayProvider = z.infer<typeof gatewayProviderSchema>;
export type DecisionGatewayProvider =
  | "workers-ai"
  | "openai"
  | "google-ai-studio";

export function getChatProvider(
  route: ChatGatewayProvider,
): ChatProviderDeclaration {
  return CHAT_PROVIDERS[route];
}

interface ModelDeclaration {
  provider: AiProvider;
  /** The pricing snapshot's provider id this model is priced under. */
  catalogProvider: string;
  /**
   * The provider's published USD per million tokens, used only while the
   * catalog row under this exact id has no rates.
   */
  listCost?: { readonly input: number; readonly output: number };
}

interface ChatModelDeclaration extends ModelDeclaration {
  role: "chat";
  gatewayProvider: ChatGatewayProvider;
}

interface EmbeddingModelDeclaration extends ModelDeclaration {
  role: "embedding";
  provider: "cloudflare";
  gatewayProvider: "workers-ai";
  dimensions: number;
  maxInputTokens: number;
  /** Neurons consumed per 1M input tokens on Workers AI. */
  neuronsPerMillionInputTokens: number;
}

interface RerankerModelDeclaration extends ModelDeclaration {
  role: "reranker";
  provider: "cloudflare";
  gatewayProvider: "workers-ai";
  maxInputTokens: number;
  /** Neurons consumed per 1M input tokens on Workers AI. */
  neuronsPerMillionInputTokens: number;
}

/**
 * A typed slot-extraction model on Workers AI (Clairic / Clairic Flash).
 * Runs directly on `/workers-ai/run/<model>` with typed field definitions.
 */
interface ExtractionModelDeclaration extends ModelDeclaration {
  role: "extraction";
  provider: "cloudflare";
  gatewayProvider: "workers-ai";
  vision: boolean;
  /** Neurons consumed per 1M input tokens on Workers AI. */
  neuronsPerMillionInputTokens: number;
}

/**
 * A model Cubby no longer calls or offers, kept so historical `AiUsage` rows
 * remain priceable and keep their label.
 */
interface RetiredModelDeclaration extends ModelDeclaration {
  role: "retired";
  /** Its job then: embeddings, or every chat tier it served. */
  served: "embedding" | readonly ChatTier[];
}

/**
 * A closed-set decision model: Jev/Clef on the gateway's native Workers AI
 * route, or OpenAI and Google Decisions over named credit routes.
 */
interface DecisionModelDeclaration extends ModelDeclaration {
  role: "decision";
  provider: "typesafe" | "cloudflare" | "openai" | "google-ai-studio";
  gatewayProvider: DecisionGatewayProvider;
  vision: boolean;
  /** Clef (the vision model) requires this selector in addition to its route model id. */
  selector?: string;
  /** pi-ai classifier model id when it differs from Cubby's `AI_MODELS` key. */
  piModelId?: string;
  /** Neurons consumed per 1M input tokens on Workers AI (Cloudflare-hosted models only). */
  neuronsPerMillionInputTokens?: number;
}

type AiModelDeclaration =
  | ChatModelDeclaration
  | EmbeddingModelDeclaration
  | RerankerModelDeclaration
  | DecisionModelDeclaration
  | ExtractionModelDeclaration
  | RetiredModelDeclaration;

type ChatModels = {
  [
    Route in ChatGatewayProvider as (typeof CHAT_PROVIDERS)[Route]["models"][ChatTier]
  ]: ChatModelDeclaration & {
    gatewayProvider: Route;
  };
};

/** One entry per model even when a provider uses it for multiple tiers. */
export function chatModelIds(route: ChatGatewayProvider) {
  return [...new Set(Object.values(CHAT_PROVIDERS[route].models))];
}

// SAFETY: the entries come directly from each provider's typed model ids.
const chatModels = Object.fromEntries(
  CHAT_PROVIDER_IDS.flatMap((route) => {
    const provider = getChatProvider(route);
    return chatModelIds(route).map((model) => [
      model,
      {
        role: "chat",
        provider: route,
        catalogProvider: provider.catalogProvider ?? route,
        gatewayProvider: route,
      },
    ]);
  }),
) as ChatModels;

/** Every model Cubby can call, keyed by the id the provider itself wants. */
export const AI_MODELS = {
  ...chatModels,
  "@cf/google/embeddinggemma-2": {
    role: "embedding",
    provider: "cloudflare",
    catalogProvider: "cloudflare-workers-ai",
    gatewayProvider: "workers-ai",
    dimensions: 512,
    maxInputTokens: 8192,
    neuronsPerMillionInputTokens: 154,
    listCost: { input: 0.001694, output: 0 },
  },
  "@cf/baai/bge-reranker-base": {
    role: "reranker",
    provider: "cloudflare",
    catalogProvider: "cloudflare-workers-ai",
    gatewayProvider: "workers-ai",
    maxInputTokens: 512,
    neuronsPerMillionInputTokens: 283,
    listCost: { input: 0.003113, output: 0 },
  },
  "text-embedding-3-small": {
    role: "retired",
    provider: "openai",
    catalogProvider: "openai",
    served: "embedding",
  },
  "gpt-5.6-luna": {
    role: "retired",
    provider: "openai",
    catalogProvider: "openai",
    served: ["fast"],
  },
  "gpt-6-sol": {
    role: "retired",
    provider: "openai",
    catalogProvider: "openai",
    served: ["quality"],
  },
  "gpt-6.1-sol": {
    role: "retired",
    provider: "openai",
    catalogProvider: "openai",
    served: ["quality"],
  },
  "claude-sonnet-5-5": {
    role: "retired",
    provider: "anthropic",
    catalogProvider: "anthropic",
    served: ["standard", "quality"],
  },
  "typesafe/jev": {
    role: "decision",
    provider: "typesafe",
    catalogProvider: "cloudflare-ai-gateway",
    gatewayProvider: "workers-ai",
    vision: false,
  },
  "@cf/cloudflare/clef-2": {
    role: "decision",
    provider: "cloudflare",
    catalogProvider: "cloudflare-workers-ai",
    gatewayProvider: "workers-ai",
    selector: "clef-2",
    vision: true,
    neuronsPerMillionInputTokens: 21_818,
    listCost: { input: 0.24, output: 0 },
  },
  // Nothing routes here now. Stored questions and usage rows still name it.
  "@cf/cloudflare/clef": {
    role: "decision",
    provider: "cloudflare",
    catalogProvider: "cloudflare-workers-ai",
    gatewayProvider: "workers-ai",
    selector: "clef",
    vision: true,
    neuronsPerMillionInputTokens: 21_818,
  },
  // Retired from production routing; stored answers and usage rows still name it.
  "@cf/cloudflare/clef-flash": {
    role: "decision",
    provider: "cloudflare",
    catalogProvider: "cloudflare-workers-ai",
    gatewayProvider: "workers-ai",
    selector: "clef-flash",
    vision: true,
    neuronsPerMillionInputTokens: 3_455,
    listCost: { input: 0.038, output: 0 },
  },
  "@cf/cloudflare/clairic-flash": {
    role: "extraction",
    provider: "cloudflare",
    catalogProvider: "cloudflare-workers-ai",
    gatewayProvider: "workers-ai",
    vision: true,
    neuronsPerMillionInputTokens: 9_091,
    listCost: { input: 0.1, output: 0 },
  },
  "@cf/cloudflare/clairic": {
    role: "extraction",
    provider: "cloudflare",
    catalogProvider: "cloudflare-workers-ai",
    gatewayProvider: "workers-ai",
    vision: true,
    neuronsPerMillionInputTokens: 21_818,
    listCost: { input: 0.24, output: 0 },
  },
  "gemini-decision-1": {
    role: "decision",
    provider: "google-ai-studio",
    catalogProvider: "google",
    gatewayProvider: "google-ai-studio",
    vision: false,
    listCost: { input: 0.1, output: 0 },
  },
  "gemini-decision-2": {
    role: "decision",
    provider: "google-ai-studio",
    catalogProvider: "google",
    gatewayProvider: "google-ai-studio",
    vision: false,
    // https://aistudio.google.com/docs/pricing#gemini-decision-2
    listCost: { input: 0.1, output: 0 },
  },
  "classifier:gpt-6-luna": {
    role: "decision",
    provider: "openai",
    catalogProvider: "openai",
    gatewayProvider: "openai",
    piModelId: "gpt-6-luna",
    vision: true,
  },
} as const satisfies Record<string, AiModelDeclaration>;

type Declared = typeof AI_MODELS;
type ModelWhere<Criteria> = {
  [Id in keyof Declared]: Declared[Id] extends Criteria ? Id : never;
}[keyof Declared];

/** The declared ids whose row matches every `criteria` field, in declaration order. */
function idsWhere<const Criteria extends Partial<AiModelDeclaration>>(
  criteria: Criteria,
): ModelWhere<Criteria>[] {
  const fields = Object.entries(criteria);
  return Object.entries(AI_MODELS)
    .filter(([, row]) => {
      const declaration = row as Readonly<Partial<AiModelDeclaration>>;
      return fields.every(
        ([key, value]) =>
          declaration[key as keyof AiModelDeclaration] === value,
      );
    })
    .map(
      ([id]) =>
        // SAFETY: the filter kept only rows whose fields equal every literal
        // in `criteria`, which is exactly `Declared[Id] extends Criteria`.
        id as ModelWhere<Criteria>,
    );
}

export type AiModelId = keyof Declared;

export const supportedChatModelSchema = z.enum(idsWhere({ role: "chat" }));
export type SupportedChatModel = z.infer<typeof supportedChatModelSchema>;

/**
 * A chat model id read back from durable state (a coordinator's identity or
 * escalation decision). A retired id reads as absent, so its owner falls back
 * to the current declaration instead of failing to resume.
 */
export const storedChatModelSchema = z
  .string()
  .transform((id) => supportedChatModelSchema.safeParse(id).data);

const supportedEmbeddingModelSchema = z.enum(idsWhere({ role: "embedding" }));
export type SupportedEmbeddingModel = z.infer<
  typeof supportedEmbeddingModelSchema
>;

const supportedRerankerModelSchema = z.enum(idsWhere({ role: "reranker" }));
export type SupportedRerankerModel = z.infer<
  typeof supportedRerankerModelSchema
>;

const supportedExtractionModelSchema = z.enum(idsWhere({ role: "extraction" }));
export type SupportedExtractionModel = z.infer<
  typeof supportedExtractionModelSchema
>;

/**
 * Every model selectable for closed-set decision questions: native decision
 * models (`role: "decision"`) plus Workers AI Clairic models
 * (`role: "extraction"`), which answer closed-set choices via enum extraction.
 */
export const supportedDecisionModelSchema = z.enum([
  ...idsWhere({ role: "decision" }),
  ...idsWhere({ role: "extraction" }),
]);
export type SupportedDecisionModel = z.infer<
  typeof supportedDecisionModelSchema
>;

export function isExtractionModel(
  model: string,
): model is SupportedExtractionModel {
  return (
    Object.hasOwn(AI_MODELS, model) &&
    // SAFETY: own-key check narrows `model` to a declared `AiModelId`.
    AI_MODELS[model as AiModelId].role === "extraction"
  );
}

/** Decision models reached over Workers AI System One. */
export const workersAiDecisionModelSchema = z.enum(
  idsWhere({ role: "decision", gatewayProvider: "workers-ai" }),
);

/** Decision models reached over OpenAI's Decisions API. */
export const openAiDecisionModelSchema = z.enum(
  idsWhere({ role: "decision", gatewayProvider: "openai" }),
);

/** Chat models reached over OpenAI's Responses API. */
export const openAiChatModelSchema = z.enum(
  idsWhere({ role: "chat", gatewayProvider: "openai" }),
);

/** Every model a feature record can name. */
export type AiModel = SupportedChatModel | SupportedDecisionModel;

/** Default tier names retained by features, manifests, and stored rows. */
export const FAST_MODEL = CHAT_PROVIDERS.openai.models.fast;
export const STANDARD_MODEL = CHAT_PROVIDERS.openai.models.standard;
export const QUALITY_MODEL = CHAT_PROVIDERS.openai.models.quality;

/**
 * The model a local Codex login answers replays with. Cubby never calls it, so
 * it has no row in {@link AI_MODELS}.
 */
export const REPLAY_PEER_MODEL = "gpt-6.3-astra";

/** The tier a requested model names, if it names one. */
export function chatTierOf(model: SupportedChatModel): ChatTier | undefined {
  return chatTierSchema.options.find(
    (tier) => CHAT_PROVIDERS.openai.models[tier] === model,
  );
}

/** A served model can represent more than one requested tier. */
export function tiersForChatModel(model: SupportedChatModel): ChatTier[] {
  const { gatewayProvider } = getChatModelConfig(model);
  return chatTierSchema.options.filter(
    (tier) => CHAT_PROVIDERS[gatewayProvider].models[tier] === model,
  );
}

/** Text decisions paid by included Google credit (first rung of the text decision ladder). */
export const INCLUDED_DECISION_MODEL =
  "gemini-decision-2" as const satisfies SupportedDecisionModel;

/** The model before {@link INCLUDED_DECISION_MODEL}; only stored rows name it. */
export const RETIRED_INCLUDED_DECISION_MODEL =
  "gemini-decision-1" as const satisfies SupportedDecisionModel;

/** The fast chat tier answering closed-set questions via OpenAI Decisions. */
export const CHAT_CLASSIFIER_MODEL =
  "classifier:gpt-6-luna" as const satisfies SupportedDecisionModel;

/**
 * TypeSafe's Jev, a closed-set text decision model served through AI Gateway
 * with TypeSafe BYOK as the final fallback rung of the text decision ladder
 * when prepaid/BYOK inference is permitted.
 */
export const TYPESAFE_DECISION_MODEL =
  "typesafe/jev" as const satisfies SupportedDecisionModel;

/** Included-only text decision ladder: Google credit, then OpenAI credit. */
export const INCLUDED_TEXT_DECISION_MODELS = [
  INCLUDED_DECISION_MODEL,
  CHAT_CLASSIFIER_MODEL,
] as const satisfies readonly SupportedDecisionModel[];

/** Shared text decision ladder: included credits first, TypeSafe BYOK last. */
export const TEXT_DECISION_MODELS = [
  ...INCLUDED_TEXT_DECISION_MODELS,
  TYPESAFE_DECISION_MODEL,
] as const satisfies readonly SupportedDecisionModel[];

/** The decision tier's default primary model (first rung of {@link TEXT_DECISION_MODELS}). */
export const DECISION_MODEL: (typeof INCLUDED_TEXT_DECISION_MODELS)[0] =
  INCLUDED_TEXT_DECISION_MODELS[0];

/**
 * The sole active vision decision model: Clef-2 on postpaid Workers AI.
 * Serves all closed-set visual decisions; text decisions use {@link TEXT_DECISION_MODELS}.
 */
export const VISION_DECISION_MODEL =
  "@cf/cloudflare/clef-2" as const satisfies SupportedDecisionModel;

/** The vision model before {@link VISION_DECISION_MODEL}. Its stored answers stay readable. */
export const RETIRED_VISION_DECISION_MODEL =
  "@cf/cloudflare/clef" as const satisfies SupportedDecisionModel;

/** Retired Workers AI fast vision classifier; stored answers and usage rows stay readable. */
export const RETIRED_FAST_VISION_DECISION_MODEL =
  "@cf/cloudflare/clef-flash" as const satisfies SupportedDecisionModel;

/** Default Workers AI typed slot-extraction model. */
export const EXTRACTION_MODEL =
  "@cf/cloudflare/clairic-flash" as const satisfies SupportedExtractionModel;

/** Higher-capacity Workers AI typed slot-extraction escalation model. */
export const EXTRACTION_ESCALATION_MODEL =
  "@cf/cloudflare/clairic" as const satisfies SupportedExtractionModel;

export const DEFAULT_EMBEDDING_MODEL =
  "@cf/google/embeddinggemma-2" as const satisfies SupportedEmbeddingModel;

/** The embedding model before {@link DEFAULT_EMBEDDING_MODEL}; only old usage rows name it. */
export const RETIRED_EMBEDDING_MODEL =
  "text-embedding-3-small" as const satisfies AiModelId;

export const DEFAULT_RERANKER_MODEL =
  "@cf/baai/bge-reranker-base" as const satisfies SupportedRerankerModel;

/**
 * The reasoning dial OpenAI's Responses API accepts. GPT-6 (like gpt-5.1)
 * supports "none" to disable reasoning entirely; pi-ai's own type omits it
 * because most reasoning models reject it, but it forwards the raw string
 * to the wire unvalidated (`openai-responses.js`'s `reasoningEffort` branch).
 */
export const openAiEffortSchema = z.enum([
  "none",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
]);
export type OpenAiEffort = z.infer<typeof openAiEffortSchema>;

/** The vendor a declared model's usage is billed to. */
export function providerFor(model: AiModelId): AiProvider {
  return AI_MODELS[model].provider;
}

/** Any declared model's row, read through the wide row type. */
export function getAiModelConfig(model: AiModelId): AiModelDeclaration {
  return AI_MODELS[model];
}

/** A chat model's declaration, read through the wide row type. */
export function getChatModelConfig(
  model: SupportedChatModel,
): ChatModelDeclaration {
  return AI_MODELS[model];
}

export function getEmbeddingModelConfig(
  model: SupportedEmbeddingModel,
): EmbeddingModelDeclaration {
  return AI_MODELS[model];
}

export function getDecisionModelConfig(
  model: SupportedExtractionModel,
): ExtractionModelDeclaration;
export function getDecisionModelConfig(
  model: Exclude<SupportedDecisionModel, SupportedExtractionModel>,
): DecisionModelDeclaration;
export function getDecisionModelConfig(
  model: SupportedDecisionModel,
): DecisionModelDeclaration | ExtractionModelDeclaration;
export function getDecisionModelConfig(
  model: SupportedDecisionModel,
): DecisionModelDeclaration | ExtractionModelDeclaration {
  return AI_MODELS[model];
}

/**
 * Workers AI daily free-neuron rate (neurons per 1M input tokens) for a
 * declared Cloudflare-hosted model, or `null` for non-Workers-AI / BYOK models.
 */
export function workersAiNeuronsPerMillionInputTokens(
  model: string,
): number | null {
  if (!Object.hasOwn(AI_MODELS, model)) return null;
  // SAFETY: own-key check narrows `model` to a declared `AiModelId`.
  const row = AI_MODELS[model as AiModelId];
  return "neuronsPerMillionInputTokens" in row
    ? row.neuronsPerMillionInputTokens
    : null;
}
