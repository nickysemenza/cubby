/** Model calls owe Answers to the kernel; transports own no application cache. */
import { AsyncLocalStorage } from "node:async_hooks";

import { runEntityId } from "@cubby/schemas/identifiers";
import { FIELDS_SCOPE } from "@cubby/schemas/kernel/capability";
import type { GatewayFetchRequest } from "@cubby/shared/ai/gateway-request";
import {
  openAiEffortSchema,
  providerFor,
  supportedChatModelSchema,
  supportedDecisionModelSchema,
} from "@cubby/shared/ai/models";
import { sql } from "drizzle-orm";
import { z } from "zod";

import { nextMailCheck } from "~/lib/household-date";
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
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { defineAsk } from "~/server/kernel/api";
import { RECORD_WAITER } from "~/server/kernel/vocab";
import { WorkSupersededError } from "~/server/kernel/work-errors";

import { storedDecisionImage, resolveDecisionMedia } from "./model-media";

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
export const modelInput = z.discriminatedUnion("kind", [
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
export const modelOutput = z.object({
  value: z.json(),
  model: z.string().nullable(),
});
export type ModelInput = z.infer<typeof modelInput>;
export type ModelOutput = z.infer<typeof modelOutput>;

type PaidModelAuthorization = {
  hasAllowance: (db: Database) => Promise<boolean>;
  reserve: (
    request: GatewayFetchRequest,
    signal: AbortSignal,
    askId: string,
  ) => Promise<void>;
};
const paidModelAuthorization = new AsyncLocalStorage<PaidModelAuthorization>();

export function withPaidModelAuthorization<T>(
  authorization: PaidModelAuthorization,
  work: () => Promise<T>,
) {
  return paidModelAuthorization.run(authorization, work);
}

export async function authorizePaidModelAsk(
  request: GatewayFetchRequest,
  signal: AbortSignal,
  askId: string,
) {
  const authorization = paidModelAuthorization.getStore();
  if (!authorization) throw new WorkSupersededError();
  await authorization.reserve(request, signal, askId);
}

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

/** Credit, plan and paid admission is checked before a model Ask becomes sent. */
export async function admitModel(
  db: Database,
  tier: AiFeature["tier"],
  context?: { runId: string | null; askId: string; background: boolean },
  planAndPaidOnly = false,
): Promise<void> {
  if (
    !context?.runId &&
    context?.background &&
    (await (
      await import("~/server/domains/run/repo/automatic-ai-stop")
    ).readAutomaticAiStop(db))
  )
    throw new (await import("~/server/kernel/work-errors")).WorkDeferredError(
      "Automatic AI work is stopped",
      nextMailCheck(),
      "provider_capacity",
      "stopped",
    );
  if (tier === "decision" || tier === "embedding") return;
  const status = await (await import("./funding")).readAiFundingStatus(db);
  if (
    (planAndPaidOnly
      ? [status.plan, status.paid]
      : [status.credit, status.openaiCredit, status.plan, status.paid]
    ).some((route) => route.availability.usable)
  )
    return;
  if (
    planAndPaidOnly &&
    (await paidModelAuthorization.getStore()?.hasAllowance(db))
  )
    return;
  throw new AiBudgetExhaustedError(status);
}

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

const featureName = (feature: AiFeature) =>
  feature.feature === "field-suggestion"
    ? "field-suggestion.choice"
    : feature.feature;
const isHistoryFeature = (feature: AiFeature) =>
  historyFeatures.some((f) => f.feature === feature.feature);
const declarations = [...AI_FEATURES, RUN_SUMMARY_FEATURE].filter(
  (feature) => feature.tier !== "embedding",
);

export const modelAsks = declarations.map((feature) =>
  defineAsk({
    feature: featureName(feature),
    producer: "model",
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
    includedRoute: (input) =>
      input.kind === "choice" && providerFor(input.model) === "cloudflare"
        ? "workers_ai"
        : null,
    retryUsageFeature: () => feature.feature,
    retryMaximumUsd: async (input) => {
      if (input.kind !== "choice") return null;
      const { decisionRetryMaximum } = await import("./decision-model");
      const model = input.images?.length
        ? (await import("@cubby/shared/ai/models")).VISION_DECISION_MODEL
        : input.model;
      return decisionRetryMaximum(model, 1);
    },
    admit: (db, context) =>
      admitModel(db, feature.tier, context, isHistoryFeature(feature)),
    async produce(input, { db, runId, attributedRunId, ask, signal }) {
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
        const value = await (
          await import("./decision-model")
        ).runDecisionChoice({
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
      const value = await (
        await import("./run-feature")
      ).runStructuredFeature<unknown>(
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
          ...(isHistoryFeature(feature) && {
            beforePaidRequest: (request) =>
              authorizePaidModelAsk(request, signal, ask.id),
          }),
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
  const found = modelAsks.find((ask) => ask.feature === featureName(feature));
  if (!found) throw new Error(`No model Ask declared for ${feature.feature}`);
  return {
    ...found,
    promptVersion: feature.promptVersion,
    admit: (
      db: Database,
      context: { runId: string | null; askId: string; background: boolean },
    ) =>
      admitModel(
        db,
        feature.tier,
        isHistoryFeature(feature) ? { ...context, background: true } : context,
        isHistoryFeature(feature),
      ),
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
