/** The Answer identity and input of a model question, built from its feature. */
import {
  openAiEffortSchema,
  supportedChatModelSchema,
  supportedDecisionModelSchema,
} from "@cubby/schemas/values/ai/models";
import { z } from "zod";

import { decisionImageSchema } from "~/server/ai/policy/decision-choice";
import type {
  AiFeature,
  AiStructuredFeature,
} from "~/server/ai/policy/features";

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

/** Every value here except `input` and `output` is hashed into `Answer.inputHash`. */
export function modelAskSpecFor(
  feature: AiFeature & Partial<Pick<AiStructuredFeature<unknown>, "schema">>,
) {
  return {
    feature:
      feature.feature === "field-suggestion"
        ? "field-suggestion.choice"
        : feature.feature,
    producer: "model" as const,
    promptVersion: feature.promptVersion,
    input: modelInput,
    output: modelOutput,
    policy: {
      tier: feature.tier,
      outputRevision: feature.schema
        ? JSON.stringify(z.toJSONSchema(feature.schema))
        : "decision-choice.v1",
    },
  };
}
