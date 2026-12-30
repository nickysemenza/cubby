import { z } from "zod";

import {
  AI_FUNDING_SOURCES,
  FUNDING_SOURCE_IDS,
  type FundingSourceId,
} from "./funding";
import {
  AI_MODELS,
  CHAT_CLASSIFIER_MODEL,
  CHAT_PROVIDERS,
  DEFAULT_EMBEDDING_MODEL,
  DEFAULT_RERANKER_MODEL,
  EXTRACTION_ESCALATION_MODEL,
  EXTRACTION_MODEL,
  INCLUDED_DECISION_MODEL,
  INCLUDED_TEXT_DECISION_MODELS,
  TEXT_DECISION_MODELS,
  TYPESAFE_DECISION_MODEL,
  VISION_DECISION_MODEL,
  chatModelIds,
  type AiModelId,
  type AiProvider,
  type ChatGatewayProvider,
} from "./models";

const aiBillingChannelSchema = z.enum([
  "credit",
  "plan",
  "workers_ai_postpaid",
  "byok_postpaid",
]);
export type AiBillingChannel = z.infer<typeof aiBillingChannelSchema>;

const aiLadderIdSchema = z.enum([
  "chat",
  "text_decision",
  "vision_decision",
  "extraction",
  "semantic",
]);
export type AiLadderId = z.infer<typeof aiLadderIdSchema>;

const aiLadderFallbackPolicySchema = z.enum([
  "funding_refusal",
  "escalation",
  "none",
]);
type AiLadderFallbackPolicy = z.infer<typeof aiLadderFallbackPolicySchema>;

export interface AiLadderRung {
  readonly id: string;
  readonly ladderId: AiLadderId;
  readonly position: number;
  readonly label: string;
  readonly provider: AiProvider;
  /** Representative primary model for rate display; chat rungs cover all tier models in `models`. */
  readonly primaryModel: AiModelId;
  readonly models: readonly AiModelId[];
  readonly billingChannel: AiBillingChannel;
  /** Funding source key when this rung draws from a tracked credit/plan funding source. */
  readonly fundingSourceId?: FundingSourceId;
  /** True on the last rung reachable under `funding: "included"` (e.g., field suggestions). */
  readonly includedCap?: true;
}

export interface AiLadderDefinition {
  readonly id: AiLadderId;
  readonly label: string;
  readonly description: string;
  readonly fallbackOn: AiLadderFallbackPolicy;
  readonly rungs: readonly AiLadderRung[];
}

function chatRungProvider(sourceId: FundingSourceId): ChatGatewayProvider {
  const source = AI_FUNDING_SOURCES[sourceId];
  return "provider" in source ? source.provider : "openai";
}

function creditSourceForProvider(
  provider: string,
): FundingSourceId | undefined {
  return FUNDING_SOURCE_IDS.find((id) => {
    const entry = AI_FUNDING_SOURCES[id];
    return "provider" in entry && entry.provider === provider;
  });
}

const INCLUDED_TEXT_SET = new Set<string>(INCLUDED_TEXT_DECISION_MODELS);
const LAST_INCLUDED_TEXT_MODEL = INCLUDED_TEXT_DECISION_MODELS.at(-1);

const TEXT_DECISION_LABELS: Record<
  (typeof TEXT_DECISION_MODELS)[number],
  string
> = {
  [INCLUDED_DECISION_MODEL]: "Gemini Decisions",
  [CHAT_CLASSIFIER_MODEL]: "OpenAI Decisions",
  [TYPESAFE_DECISION_MODEL]: "TypeSafe BYOK",
};

/**
 * Single declarative catalog of every active AI routing ladder in Cubby (ADR 0045).
 * Both runtime routing and this catalog consume the shared model and funding
 * declarations (`FUNDING_SOURCE_IDS`, `TEXT_DECISION_MODELS`, `INCLUDED_TEXT_DECISION_MODELS`,
 * `VISION_DECISION_MODEL`, `EXTRACTION_MODEL`, etc.) so rung order, billing
 * channels, and included-funding caps stay aligned.
 */
export const AI_LADDERS: readonly AiLadderDefinition[] = [
  {
    id: "chat",
    label: "Frontier Chat",
    description: "Agents, structured extraction, image description",
    fallbackOn: "funding_refusal",
    rungs: FUNDING_SOURCE_IDS.map((sourceId, index) => {
      const gatewayProvider = chatRungProvider(sourceId);
      const source = AI_FUNDING_SOURCES[sourceId];
      const models = chatModelIds(gatewayProvider);
      return {
        id: `chat:${sourceId}`,
        ladderId: "chat",
        position: index + 1,
        label: source.label,
        provider: gatewayProvider,
        primaryModel: CHAT_PROVIDERS[gatewayProvider].models.standard,
        models,
        billingChannel: sourceId === "plan" ? "plan" : "credit",
        fundingSourceId: sourceId,
      };
    }),
  },
  {
    id: "text_decision",
    label: "Text Decisions",
    description: "Field suggestions, mail triage, semantic matching",
    fallbackOn: "funding_refusal",
    rungs: TEXT_DECISION_MODELS.map((model, index) => {
      const config = AI_MODELS[model];
      const isIncluded = INCLUDED_TEXT_SET.has(model);
      return {
        id: `text_decision:${model}`,
        ladderId: "text_decision",
        position: index + 1,
        label: TEXT_DECISION_LABELS[model],
        provider: config.provider,
        primaryModel: model,
        models: [model],
        billingChannel: isIncluded ? "credit" : "byok_postpaid",
        fundingSourceId: isIncluded
          ? creditSourceForProvider(config.gatewayProvider)
          : undefined,
        ...(model === LAST_INCLUDED_TEXT_MODEL
          ? { includedCap: true as const }
          : {}),
      };
    }),
  },
  {
    id: "vision_decision",
    label: "Vision Decisions",
    description: "Cover verification, hero photo, cookbook page triage",
    fallbackOn: "none",
    rungs: [
      {
        id: `vision_decision:${VISION_DECISION_MODEL}`,
        ladderId: "vision_decision",
        position: 1,
        label: "Workers AI · Clef-2",
        provider: AI_MODELS[VISION_DECISION_MODEL].provider,
        primaryModel: VISION_DECISION_MODEL,
        models: [VISION_DECISION_MODEL],
        billingChannel: "workers_ai_postpaid",
      },
    ],
  },
  {
    id: "extraction",
    label: "Typed Extraction",
    description: "Clairic slot extraction and escalation",
    fallbackOn: "escalation",
    rungs: [
      {
        id: `extraction:${EXTRACTION_MODEL}`,
        ladderId: "extraction",
        position: 1,
        label: "Clairic Flash",
        provider: AI_MODELS[EXTRACTION_MODEL].provider,
        primaryModel: EXTRACTION_MODEL,
        models: [EXTRACTION_MODEL],
        billingChannel: "workers_ai_postpaid",
      },
      {
        id: `extraction:${EXTRACTION_ESCALATION_MODEL}`,
        ladderId: "extraction",
        position: 2,
        label: "Clairic (escalate)",
        provider: AI_MODELS[EXTRACTION_ESCALATION_MODEL].provider,
        primaryModel: EXTRACTION_ESCALATION_MODEL,
        models: [EXTRACTION_ESCALATION_MODEL],
        billingChannel: "workers_ai_postpaid",
      },
    ],
  },
  {
    id: "semantic",
    label: "Semantic / Workers AI",
    description: "Embeddings and search reranking",
    fallbackOn: "none",
    rungs: [
      {
        id: `semantic:${DEFAULT_EMBEDDING_MODEL}`,
        ladderId: "semantic",
        position: 1,
        label: "EmbeddingGemma",
        provider: AI_MODELS[DEFAULT_EMBEDDING_MODEL].provider,
        primaryModel: DEFAULT_EMBEDDING_MODEL,
        models: [DEFAULT_EMBEDDING_MODEL],
        billingChannel: "workers_ai_postpaid",
      },
      {
        id: `semantic:${DEFAULT_RERANKER_MODEL}`,
        ladderId: "semantic",
        position: 2,
        label: "BGE Reranker",
        provider: AI_MODELS[DEFAULT_RERANKER_MODEL].provider,
        primaryModel: DEFAULT_RERANKER_MODEL,
        models: [DEFAULT_RERANKER_MODEL],
        billingChannel: "workers_ai_postpaid",
      },
    ],
  },
] as const;

export const AI_LADDER_RUNGS: readonly AiLadderRung[] = AI_LADDERS.flatMap(
  (ladder) => ladder.rungs,
);

const NON_CHAT_RUNG_BY_MODEL = new Map<string, AiLadderRung>(
  AI_LADDERS.filter((ladder) => ladder.id !== "chat").flatMap((ladder) =>
    ladder.rungs.flatMap((rung) =>
      rung.models.map((model) => [model, rung] as const),
    ),
  ),
);

const CHAT_CREDIT_RUNG_BY_PROVIDER = new Map<string, AiLadderRung>(
  AI_LADDERS.find((ladder) => ladder.id === "chat")!
    .rungs.filter((rung) => rung.billingChannel === "credit")
    .map((rung) => [rung.provider, rung] as const),
);

export type UsageLadderAttribution =
  | { readonly ladderId: AiLadderId; readonly rungId: string }
  | { readonly ladderId: "historical"; readonly rungId: string };

/**
 * Partition any recorded `AiUsage` or summary row into exactly one ladder rung
 * (or `"historical"` for retired/unmapped models) so pivot totals never
 * double-count shared models across OpenAI credit vs ChatGPT plan or Claude tiers.
 */
export function attributeUsageToLadderRung(row: {
  model: string;
  provider: string;
  transport?: string | null;
  billingReasons?: readonly string[] | null;
  billingReason?: string | null;
}): UsageLadderAttribution {
  const isPlan =
    row.transport === "chatgpt" ||
    row.billingReason === "plan" ||
    Boolean(row.billingReasons?.includes("plan"));
  const declared = Object.hasOwn(AI_MODELS, row.model)
    ? AI_MODELS[row.model as AiModelId]
    : undefined;

  if (declared?.role === "chat") {
    if (isPlan) return { ladderId: "chat", rungId: "chat:plan" };
    const creditRung = CHAT_CREDIT_RUNG_BY_PROVIDER.get(declared.provider);
    if (creditRung) return { ladderId: "chat", rungId: creditRung.id };
  }

  const direct = NON_CHAT_RUNG_BY_MODEL.get(row.model);
  if (direct) return { ladderId: direct.ladderId, rungId: direct.id };

  return {
    ladderId: "historical",
    rungId: `historical:${row.provider}:${row.model}`,
  };
}
