import {
  AI_FUNDING_SOURCES,
  allowsFunding,
  FUNDING_SOURCE_IDS,
  type FundingPolicy,
} from "@cubby/schemas/values/ai/funding";
/** Pure model Ask declarations, schemas, and admission shared by Ask definitions and runners. */
import {
  openAiEffortSchema,
  providerFor,
  supportedChatModelSchema,
  supportedDecisionModelSchema,
} from "@cubby/schemas/values/ai/models";
import { z } from "zod";

import { AiBudgetExhaustedError } from "~/server/ai/budget";
import { decisionImageSchema } from "~/server/ai/policy/decision-choice";
import {
  AI_FEATURES,
  RUN_SUMMARY_FEATURE,
  historyFeatures,
} from "~/server/ai/policy/features";
import type {
  AiFeature,
  AiStructuredFeature,
} from "~/server/ai/policy/features";
import type { Database } from "~/server/db";

import { readAiFundingStatus } from "./funding";
import { storedDecisionImage } from "./model-media";

const source = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("url"),
    value: z.string(),
    mimeType: z.string().optional(),
    contentHash: z.string().optional(),
  }),
  z.object({
    type: z.literal("inline"),
    value: z.string(),
    mimeType: z.string(),
  }),
]);
export const modelRequest = z.object({
  systemPrompts: z.array(z.string()),
  messages: z.array(
    z.object({
      role: z.literal("user"),
      content: z.union([
        z.string(),
        z.array(
          z.union([
            z.object({ type: z.literal("text"), content: z.string() }),
            z.object({ type: z.literal("image"), source }),
            z.object({
              type: z.literal("document"),
              source: z.object({
                type: z.enum(["url", "inline"]),
                value: z.string(),
                mimeType: z.string(),
              }),
            }),
          ]),
        ),
      ]),
    }),
  ),
});
const modelInput = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("structured"),
    request: modelRequest,
    model: supportedChatModelSchema,
    tier: z.enum(["fast", "standard", "quality"]).optional(),
    revision: z.json().optional(),
    parameters: z
      .object({
        maxTokens: z.number(),
        effort: openAiEffortSchema.optional(),
        schema: z.record(z.string(), z.json()),
      })
      .optional(),
  }),
  z.object({
    kind: z.literal("choice"),
    model: supportedDecisionModelSchema,
    subject: z.string(),
    rules: z.string(),
    choices: z.array(z.string()),
    allowNone: z.boolean(),
    images: z
      .array(z.union([decisionImageSchema, storedDecisionImage]))
      .optional(),
  }),
]);
const modelOutput = z.object({
  value: z.json(),
  model: z.string().nullable(),
});
export type ModelInput = z.infer<typeof modelInput>;
export type ModelOutput = z.infer<typeof modelOutput>;

/** Capture every structured transport parameter before the Ask is queued. */
export function structuredModelInput<T>(
  feature: AiStructuredFeature<T>,
  request: z.infer<typeof modelRequest>,
  revision?: z.infer<ReturnType<typeof z.json>>,
) {
  return {
    kind: "structured" as const,
    request,
    model: feature.model,
    tier: feature.tier,
    revision,
    parameters: {
      maxTokens: feature.maxTokens,
      effort: feature.effort,
      schema: z
        .record(z.string(), z.json())
        .parse(z.toJSONSchema(feature.schema)),
    },
  };
}

/**
 * A chat-tier model Ask becomes sent only while one of its funding sources is
 * usable under its funding policy.
 */
export async function admitModel(
  db: Database,
  tier: AiFeature["tier"],
  funding?: FundingPolicy,
): Promise<void> {
  if (tier === "decision" || tier === "embedding" || tier === "extraction")
    return;
  const status = await readAiFundingStatus(db);
  if (
    FUNDING_SOURCE_IDS.some(
      (id) =>
        status[id].availability.usable &&
        allowsFunding(funding, AI_FUNDING_SOURCES[id].funding),
    )
  )
    return;
  throw new AiBudgetExhaustedError(status);
}

export const modelAskFeatureName = (feature: AiFeature) =>
  feature.feature === "field-suggestion"
    ? "field-suggestion.choice"
    : feature.feature;
const isHistoryFeature = (feature: AiFeature) =>
  historyFeatures.some((f) => f.feature === feature.feature);
export const modelAskFunding = (
  feature: AiFeature,
): FundingPolicy | undefined =>
  isHistoryFeature(feature) ? "plan-and-paid" : undefined;
const isModelAskFeature = (feature: AiFeature) =>
  feature.tier !== "embedding" && feature.tier !== "extraction";

export const modelAskDeclarations = [
  ...AI_FEATURES,
  RUN_SUMMARY_FEATURE,
].filter(isModelAskFeature);

const modelAskSpecs = modelAskDeclarations.map((feature) => ({
  type: "ask" as const,
  maxAttempts: 5,
  feature: modelAskFeatureName(feature),
  producer: "model" as const,
  hosted: isHistoryFeature(feature),
  promptVersion: feature.promptVersion,
  input: modelInput,
  output: modelOutput,
  policy: {
    tier: feature.tier,
    outputRevision:
      "schema" in feature
        ? JSON.stringify(z.toJSONSchema(feature.schema))
        : "decision-choice.v1",
  },
  label: feature.feature,
  includedRoute: (input: ModelInput) =>
    input.kind === "choice" && providerFor(input.model) === "cloudflare"
      ? ("workers_ai" as const)
      : null,
  admit: (db: Database) =>
    admitModel(db, feature.tier, modelAskFunding(feature)),
}));

export function modelAskSpecFor(
  feature: AiFeature &
    Partial<
      Pick<AiStructuredFeature<unknown>, "schema" | "maxTokens" | "effort">
    >,
) {
  const found = modelAskSpecs.find(
    (ask) => ask.feature === modelAskFeatureName(feature),
  );
  if (!found) throw new Error(`No model Ask declared for ${feature.feature}`);
  return {
    ...found,
    promptVersion: feature.promptVersion,
    admit: (db: Database) =>
      admitModel(db, feature.tier, modelAskFunding(feature)),
    policy: {
      ...found.policy,
      tier: feature.tier,
      ...(feature.schema
        ? {
            outputRevision: JSON.stringify(z.toJSONSchema(feature.schema)),
            maxTokens: feature.maxTokens,
            effort: feature.effort,
          }
        : {}),
    },
  };
}
