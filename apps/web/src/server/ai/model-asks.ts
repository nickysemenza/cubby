/** Model calls owe Answers to the kernel; transports own no application cache. */
import { runEntityId } from "@cubby/schemas/identifiers";
import { FIELDS_SCOPE } from "@cubby/schemas/kernel/capability";
import { sql } from "drizzle-orm";
import { z } from "zod";

import type {
  AiFeature,
  AiStructuredFeature,
} from "~/server/ai/policy/features";
import type { Database } from "~/server/db";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { defineAsk } from "~/server/kernel/declare";
import { RECORD_WAITER } from "~/server/kernel/vocab";

import { runDecisionChoice } from "./decision-model";
import {
  admitModel,
  isHistoryFeature,
  modelAskDeclarations,
  modelAskFeatureName,
  modelAskSpecFor,
} from "./model-ask-spec";
import { resolveDecisionMedia } from "./model-media";
import { runStructuredFeature } from "./run-feature";

export {
  admitModel,
  modelInput,
  modelOutput,
  structuredModelInput,
  type ModelInput,
  type ModelOutput,
} from "./model-ask-spec";

/**
 * The record a queued model Ask is for, from its waiters, so the producer's
 * usage row names it. An inline call carries its caller's entity instead. An
 * Ask several records wait on names none: no single record paid for it.
 */
async function askEntity(
  db: Database,
  askId: string,
): Promise<{ entityKind: string; entityId: string } | null> {
  const result = await repositoryQueries(db).execute<{ key: string }>(sql`
    SELECT DISTINCT "scopeKey" AS key FROM "AskScope"
    WHERE "askId" = ${askId}::uuid AND "cancelledAt" IS NULL
      AND "scopeKind" IN (${RECORD_WAITER}, ${FIELDS_SCOPE})
      AND "scopeKey" NOT LIKE ${"run:%"}
    LIMIT 2`);
  const [only, other] = result.rows;
  if (!only || other) return null;
  const split = only.key.indexOf(":");
  return split > 0
    ? {
        entityKind: only.key.slice(0, split),
        entityId: only.key.slice(split + 1),
      }
    : null;
}

export const modelAsks = modelAskDeclarations.map((feature) =>
  defineAsk({
    ...modelAskSpecFor(feature),
    async produce(input, { db, runId, attributedRunId, ask }) {
      const usage = {
        db,
        operation: feature.feature,
        runId: runId ? runEntityId.parse(runId) : undefined,
        attributedRunId: attributedRunId
          ? runEntityId.parse(attributedRunId)
          : undefined,
        // Decision Asks name the record they decide; structured ones skip the read.
        entity: input.kind === "choice" ? await askEntity(db, ask.id) : null,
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
          images: input.images
            ? await resolveDecisionMedia(input.images)
            : undefined,
          usage,
          decisionModel: input.model,
        });
        return {
          output: { value: z.json().parse(value), model: input.model },
          model: input.model,
          tier: feature.tier,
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
          planAndPaidOnly: isHistoryFeature(feature),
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
  }),
);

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
    admit: (db: Database) =>
      admitModel(db, feature.tier, isHistoryFeature(feature)),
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
