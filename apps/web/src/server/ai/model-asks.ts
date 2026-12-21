/** Model calls produce cached Answers directly; transports own no application cache. */
import { runEntityId } from "@cubby/schemas/identifiers";
import { isExtractionModel } from "@cubby/schemas/values/ai/models";
import { z } from "zod";

import type {
  AiFeature,
  AiStructuredFeature,
} from "~/server/ai/policy/features";
import type { Database } from "~/server/db";

import { runDecisionChoice } from "./decision-model";
import {
  modelAskFunding,
  modelAskDeclarations,
  modelAskFeatureName,
  modelAskSpecFor,
  type ModelInput,
  type ModelOutput,
} from "./model-ask-spec";
import { runStructuredFeature } from "./run-feature";

export {
  structuredModelInput,
  type ModelInput,
  type ModelOutput,
} from "./model-ask-spec";

export const modelAsks = modelAskDeclarations.map((feature) => ({
  ...modelAskSpecFor(feature),
  async produce(
    input: ModelInput,
    {
      db,
      runId,
      attributedRunId,
      ask,
    }: {
      db: Database;
      runId?: string | null;
      attributedRunId?: string | null;
      ask: { id: string; promptVersion?: string | null };
    },
  ): Promise<{
    output: ModelOutput;
    model?: string | null;
    tier?: string;
    raw?: string;
  }> {
    const usage = {
      db,
      operation: feature.feature,
      runId: runId ? runEntityId.parse(runId) : undefined,
      attributedRunId: attributedRunId
        ? runEntityId.parse(attributedRunId)
        : undefined,
      entity: null,
      applicationCache: false,
    };
    if (input.kind === "choice") {
      if (feature.tier !== "decision")
        throw new Error("A structured feature cannot answer a choice Ask");
      const value = await runDecisionChoice({
        feature: {
          ...feature,
          promptVersion: ask.promptVersion ?? feature.promptVersion,
        },
        ...input,
        images: input.images?.map((image) => {
          if (typeof image !== "string" && "key" in image) {
            throw new Error(
              "Stored AI media is no longer persisted in R2; pass inline images",
            );
          }
          return image;
        }),
        usage,
        decisionModel: input.model,
      });
      return {
        output: { value: z.json().parse(value), model: input.model },
        model: input.model,
        tier: isExtractionModel(input.model) ? "extraction" : feature.tier,
      };
    }
    if (!("schema" in feature))
      throw new Error("A choice feature cannot answer a structured Ask");
    let model: string | null = null;
    let details: { raw: string; tier: string } | undefined;
    const value = await runStructuredFeature<unknown>(
      {
        ...feature,
        promptVersion: ask.promptVersion ?? feature.promptVersion,
        model: input.model,
        tier: input.tier ?? feature.tier,
        ...(input.parameters
          ? {
              maxTokens: input.parameters.maxTokens,
              effort: input.parameters.effort,
              schema: z.fromJSONSchema(input.parameters.schema),
            }
          : {}),
      },
      input.request,
      {
        ...usage,
        funding: modelAskFunding(feature),
        onProduced: (response) => {
          details = response;
        },
        onAnswered: (answered) => {
          model = answered;
        },
      },
    );
    return {
      output: { value: z.json().parse(value), model },
      model,
      tier: input.tier ?? feature.tier,
      ...details,
    };
  },
}));

export function modelAskFor(
  feature: AiFeature &
    Partial<
      Pick<AiStructuredFeature<unknown>, "schema" | "maxTokens" | "effort">
    >,
) {
  const found = modelAsks.find(
    (ask) => ask.feature === modelAskFeatureName(feature),
  );
  if (!found) throw new Error(`No model Ask declared for ${feature.feature}`);
  return {
    ...found,
    promptVersion: feature.promptVersion,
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
