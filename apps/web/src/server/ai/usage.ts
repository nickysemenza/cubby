import { runEntityId, type RunId } from "@cubby/schemas/identifiers";
import type { AiUsageTransport } from "@cubby/schemas/telemetry";
import type {
  FundingPolicy,
  InferenceFunding,
} from "@cubby/schemas/values/ai/funding";
import {
  type ChatTier,
  providerFor,
  type SupportedChatModel,
  workersAiNeuronsPerMillionInputTokens,
} from "@cubby/schemas/values/ai/models";
import {
  atFlexTier,
  accountAiUsage,
  type AiAvoidedUsage,
  type AiCostEvidence,
  WORKERS_AI_DAILY_INCLUDED_NEURONS,
  WORKERS_AI_USD_PER_NEURON,
} from "@cubby/schemas/values/ai/pricing";
import { getErrorMessage } from "@cubby/schemas/values/error-utils";
import type { z } from "zod";

import type { DirectAnswerOwner } from "~/server/ai/direct-answer";
import type { GatewayCallOptions } from "~/server/ai/gateway";
import { CUBBY_AI_GATEWAY_ID } from "~/server/ai/gateway-metadata";
import {
  creditFundingFor,
  isCreditFunding,
  type GatewayResponseInfo,
} from "~/server/ai/gateway-request";
import type { AiFeature } from "~/server/ai/policy/features";
import { insideProduce, recordProducedCost } from "~/server/ai/produce-ledger";
import type { ApplicationCacheStatus } from "~/server/ai/response-cache";
import {
  afterResponse,
  getAiGatewayEgress,
  getSourceRelease,
} from "~/server/cf-env";
import type { Database } from "~/server/db";
import { recordAskCallMetric } from "~/server/observability/analytics-engine";
import { usageModelTier } from "~/server/observability/execution-tier";
import { createLogger } from "~/server/observability/log";
import { emitTelemetry } from "~/server/observability/telemetry";
import { persistTelemetryMessages } from "~/server/observability/telemetry-repo";

import { noteChatGptPlanOutcome } from "./chatgpt/client";
import type { FundingRefusal } from "./funding-refusal";
import { snapshotAiUsagePrice } from "./pricing";

const log = createLogger("ai-usage");

export interface AiUsagePort {
  emit: typeof emitTelemetry;
  beforeReturn?: boolean;
  snapshot?: typeof snapshotAiUsagePrice;
}

/** Serial work that reads its own usage needs each row committed before the call returns. */
const inlineBudgetUsage: AiUsagePort = {
  beforeReturn: true,
  emit: async (db, event) => {
    await persistTelemetryMessages(db, [event]);
  },
};

const productionAiUsagePort: AiUsagePort = {
  emit: emitTelemetry,
  snapshot: snapshotAiUsagePrice,
};

// Open provider/model strings retain external extractor usage; the registry
// captures the standard quote, and supplied charged estimates keep their evidence.
/** What one call site supplies about *this* call. */
export interface AiRunContext<T = unknown> extends Pick<
  GatewayCallOptions,
  "beforePaidRequest" | "beforePlanRequest" | "beforeIncludedRequest"
> {
  /**
   * Where the `AiUsage` row is written. Omit to run without usage accounting
   * (the eval harness and smoke paths that have no database).
   */
  db?: Database;
  /** The member or agent session this call belongs to; automatic work has none. */
  runId?: RunId;
  /** The Run recorded on usage when admission belongs to the producer. */
  attributedRunId?: RunId;
  /**
   * With no Run, a member is waiting on this answer. Anything else without a Run is
   * automatic work, which takes the flex tier.
   */
  interactive?: boolean;
  /** The code path placing the call — `suggestCategory`, `select`, … */
  operation: string;
  /** Correlates calls emitted while one durable job is executing. */
  job?: { kind: string; id: string } | null;
  entity?: { entityKind: string; entityId: string } | null;
  /** Whether the *caller's* own cache (AiAnalysis) hit, for the usage row. */
  cacheStatus?: "hit" | "miss" | "none";
  applicationCacheStatus?: ApplicationCacheStatus;
  /**
   * `false` when the caller already holds this call's in-flight claim: a
   * kernel Ask claims its `inputHash` on the same response cache.
   */
  applicationCache?: boolean;
  /** The caller already owns durable Ask settlement for this inference. */
  ownAsk?: boolean;
  /** Restrict which funding sources can answer this call. */
  funding?: FundingPolicy;
  /** Saved artifact metadata covered by the model Ask envelope. */
  answerRevision?: z.infer<ReturnType<typeof z.json>>;
  /**
   * Skip the gateway's response cache despite an identical request body —
   * what a "regenerate" action needs, since an unchanged prompt would
   * otherwise return the very answer the user just rejected.
   */
  force?: boolean;
  /**
   * Reject a structured output the schema alone can't catch — cross-field
   * invariants like "every operation id a plan references must be defined
   * in that same plan" (recipe-flow's `assessRecipeFlowCandidate`). When
   * this rejects the first answer, {@link runStructuredFeature} spends
   * exactly one repair call before giving up: it appends a follow-up turn
   * naming the issues and the rejected answer, then validates the retry the
   * same way. One attempt, not a loop — the old recipe-flow two-pass repair
   * had the same bound, for the same reason (cost: a validator that never
   * settles must not be free to keep re-prompting a paid model forever).
   */
  validate?: (output: T) => { ok: true } | { ok: false; issues: string[] };
  /**
   * Lowest tier the structured escalation ladder may start at. Omit to start
   * at `"fast"` (ADR 0027); set to e.g. `"standard"` when an explicit
   * escalation request must not retry the fast tier.
   */
  minTier?: ChatTier;
  /**
   * Receives the model that produced the returned answer, which the funding
   * ladder may choose over the feature's declared model. A cache hit reports
   * the model that originally answered, so stored provenance survives later
   * ladder changes.
   */
  onAnswered?: (model: SupportedChatModel) => void;
  /**
   * Receives the answering call's token counts — both for fresh compute
   * answers and for application-cache replays that retained `avoidedUsage`.
   */
  onUsage?: (usage: AiAvoidedUsage) => void;
  /** The retained response supplied to the kernel Answer writer. */
  onProduced?: (details: { raw: string; tier: string }) => void;
}

/** An ended admitting Run still owns attribution. Only a live Run owns admission. */
export function askUsage<T>(
  ctx: AiRunContext<T>,
  owner: Pick<DirectAnswerOwner, "runId" | "attributedRunId">,
): AiRunContext<T> {
  const detached = ctx.runId !== undefined && owner.runId === null;
  return {
    ...ctx,
    runId: owner.runId ? runEntityId.parse(owner.runId) : undefined,
    attributedRunId: owner.attributedRunId
      ? runEntityId.parse(owner.attributedRunId)
      : ctx.attributedRunId,
    ...(detached && {
      interactive: false,
      beforeIncludedRequest: undefined,
      beforePaidRequest: undefined,
      beforePlanRequest: undefined,
    }),
    applicationCache: false,
  };
}

/** The call-site fields a usage row takes from an {@link AiRunContext}. */
export type UsageCallContext = Pick<
  AiRunContext,
  | "db"
  | "runId"
  | "attributedRunId"
  | "operation"
  | "job"
  | "entity"
  | "cacheStatus"
  | "funding"
  | "ownAsk"
>;

/** What one call did; the rest of the row comes from the feature and context. */
export interface FeatureUsageOutcome {
  /** What carried the call; `cache` when an answer replayed without one. */
  transport: AiUsageTransport;
  durationMs: number;
  funding?: InferenceFunding | null;
  httpStatus?: number | null;
  refusal?: FundingRefusal | null;
  inputTokens?: number | null;
  outputTokens?: number | null;
  cacheReadTokens?: number | null;
  cacheWriteTokens?: number | null;
  standardCost?: number | null;
  costEvidence?: AiCostEvidence | null;
  chargedCost?: number | null;
  attempt?: number;
  status?: "succeeded" | "failed";
  gatewayLogId?: string | null;
  gatewayCacheStatus?: GatewayResponseInfo["gatewayCacheStatus"];
  /** A failed call's provider refusal or error. */
  failure?: string;
  /** Overrides the context's caller-cache status for this row. */
  cacheStatus?: "hit" | "miss" | "none";
  applicationCacheStatus?: ApplicationCacheStatus;
  avoidedUsage?: AiAvoidedUsage | null;
}

/**
 * The usage row for a declared feature's call: chat-tier (from the
 * `AssistantMessage` pi-ai returns), the decision model's raw gateway fetch, embeddings, and
 * an answer replayed from the caller's own cache (`AiAnalysis`). Provider
 * comes from the model declaration. Calls outside a feature declaration (the
 * cookbook forwarder, audit recovery, the import agent) call `recordAiUsage`
 * directly; each call is still recorded by exactly one of them.
 */
export async function recordFeatureUsage(
  spec: Pick<AiFeature, "feature" | "model"> & { tier?: string },
  ctx: UsageCallContext,
  outcome: FeatureUsageOutcome,
): Promise<void> {
  if (!ctx.db || outcome.refusal?.local) return;
  const contextFunding =
    ctx.funding === "included" || ctx.funding === "plan-and-paid"
      ? undefined
      : ctx.funding;
  const funding = outcome.funding ?? contextFunding;
  if (outcome.transport !== "cache")
    recordAskCallMetric({
      feature: spec.feature,
      tier: spec.tier ?? usageModelTier(spec.model),
      rung:
        funding ??
        (outcome.costEvidence?.billingReason === "subscriber_credit"
          ? (creditFundingFor(providerFor(spec.model)) ?? "unknown")
          : outcome.transport === "chatgpt"
            ? "subscription"
            : outcome.transport === "gateway"
              ? "paid"
              : "unknown"),
      rateLimited:
        outcome.status === "failed" &&
        (outcome.httpStatus != null
          ? outcome.httpStatus === 429
          : /\b429\b/u.test(outcome.failure ?? "")),
    });
  await recordAiUsage(
    ctx.db,
    {
      provider: providerFor(spec.model),
      model: spec.model,
      feature: spec.feature,
      operation: ctx.operation,
      runId: ctx.attributedRunId ?? ctx.runId,
      jobKind: ctx.job?.kind ?? null,
      jobId: ctx.job?.id ?? null,
      entity: ctx.entity ?? null,
      inputTokens: outcome.inputTokens ?? null,
      outputTokens: outcome.outputTokens ?? null,
      cacheReadTokens: outcome.cacheReadTokens ?? null,
      cacheWriteTokens: outcome.cacheWriteTokens ?? null,
      standardCost: outcome.standardCost ?? null,
      costEvidence:
        outcome.costEvidence ??
        (isCreditFunding(funding ?? undefined) && outcome.status === "succeeded"
          ? {
              standard: null,
              charged: null,
              billingReason: "subscriber_credit",
            }
          : null),
      chargedCost: outcome.chargedCost ?? null,
      attempt: outcome.attempt,
      status: outcome.status,
      gatewayLogId: outcome.gatewayLogId ?? null,
      gatewayCacheStatus: outcome.gatewayCacheStatus ?? null,
      failure: outcome.failure ?? null,
      durationMs: outcome.durationMs,
      cacheStatus: outcome.cacheStatus ?? ctx.cacheStatus ?? "none",
      applicationCacheStatus: outcome.applicationCacheStatus,
      transport: outcome.transport,
      avoidedUsage: outcome.avoidedUsage ?? null,
    },
    ctx.funding === "plan-and-paid" || ctx.ownAsk
      ? inlineBudgetUsage
      : undefined,
  );
}

/**
 * An application response-cache (`withAiResponseCache`) answer: no upstream
 * call, so transport `cache`, no tokens, zero charged cost and attempts. The
 * standard comparison prices the tokens the cached answer originally
 * consumed; an entry published without them leaves it unknown. A Gateway
 * response-cache hit is different — it still went through the gateway.
 */
export function recordApplicationCacheHit(
  spec: Pick<AiFeature, "feature" | "model">,
  ctx: UsageCallContext,
  durationMs: number,
  avoidedUsage: AiAvoidedUsage | null,
): Promise<void> {
  return recordFeatureUsage(spec, ctx, {
    transport: "cache",
    durationMs,
    inputTokens: 0,
    outputTokens: 0,
    applicationCacheStatus: "hit",
    avoidedUsage,
  });
}

export type RecordAiUsageInput = {
  provider: string;
  model: string;
  standardCost?: number | null;
  chargedCost?: number | null;
  costEvidence?: AiCostEvidence | null;
  feature: string;
  operation: string;
  /** The session this call belongs to; automatic work has none. */
  runId?: RunId;
  jobKind?: string | null;
  jobId?: string | null;
  inputTokens?: number | null;
  outputTokens?: number | null;
  /** Prompt-cache tokens, when the adapter reports them. */
  cacheReadTokens?: number | null;
  cacheWriteTokens?: number | null;
  attempt?: number;
  status?: "succeeded" | "failed";
  gatewayLogId?: string | null;
  /** A failed call's provider refusal or error; scrubbed and bounded here. */
  failure?: string | null;
  /**
   * The gateway's own response-cache verdict. Not persisted: a `hit` was not
   * billed, so charged cost is zero; comparison evidence and caller cache stay.
   */
  gatewayCacheStatus?: "hit" | "miss" | null;
  eventId?: string;
  durationMs: number;
  /** The *caller's* own cache (AiAnalysis, a flow artifact), never the gateway's. */
  cacheStatus?: "hit" | "miss" | "none" | null;
  applicationCacheStatus?: "hit" | "miss" | "none" | null;
  /** What carried the call; `unknown` only when the caller has no evidence. */
  transport: AiUsageTransport;
  entity?: { entityKind: string; entityId: string } | null;
  /** OpenAI served the call at the flex tier; its list price is half. */
  serviceTier?: "flex";
  /**
   * An application-cache replay's original token usage. It prices the
   * replay's standard comparison; the row's token columns stay as reported.
   */
  avoidedUsage?: AiAvoidedUsage | null;
};

/**
 * Best-effort AI usage telemetry; never changes the owning AI operation.
 *
 * Every row passes through here, so the accounting rules live here: a `cache`
 * replay made no model call (zero attempts and charged cost; its comparison
 * prices `avoidedUsage` when the entry retained it), and neither ChatGPT plan
 * usage nor a gateway response-cache hit is API spend — both keep their
 * attempts, transport, and token evidence.
 */
async function usageBilling(
  input: RecordAiUsageInput,
  snapshotPrice: NonNullable<AiUsagePort["snapshot"]>,
) {
  const replayed = input.transport === "cache";
  const reason =
    input.transport === "chatgpt"
      ? "plan"
      : replayed || input.gatewayCacheStatus === "hit"
        ? "cache"
        : (input.costEvidence?.billingReason ?? "standard");
  const gatewayReplay = input.gatewayCacheStatus === "hit";
  const positiveTokens = [
    input.inputTokens,
    input.outputTokens,
    input.cacheReadTokens,
    input.cacheWriteTokens,
  ].some((tokens) => tokens != null && tokens > 0);
  // A rate snapshot calculated from zero placeholders is not evidence of an inference.
  const retainedComparison =
    input.standardCost != null &&
    input.costEvidence?.standard?.pricingSnapshot != null &&
    (!gatewayReplay ||
      positiveTokens ||
      input.standardCost !== 0 ||
      input.costEvidence.standard.source === "provider_reported");
  const sdkPriced =
    retainedComparison &&
    input.costEvidence?.standard?.pricingSource === "pi_sdk";
  const supportedComparison = replayed
    ? retainedComparison
    : !gatewayReplay || positiveTokens || retainedComparison;
  const quotableTokens = (!replayed && !gatewayReplay) || positiveTokens;
  // A replay's comparison is the original inference it avoided, priced now.
  const avoidedUsage =
    replayed &&
    input.avoidedUsage &&
    [
      input.avoidedUsage.inputTokens,
      input.avoidedUsage.outputTokens,
      input.avoidedUsage.cacheReadTokens,
      input.avoidedUsage.cacheWriteTokens,
    ].some((tokens) => tokens != null && tokens > 0)
      ? input.avoidedUsage
      : null;
  // Chat calls priced by pi-ai already carry usage.cost and a captured rate
  // snapshot (including context tiers and flex rates); only unpriced/non-pi
  // calls and application-cache avoided usage consult the models.dev catalog.
  const quoted = avoidedUsage
    ? await snapshotPrice(input.provider, input.model, avoidedUsage)
    : !sdkPriced && supportedComparison && quotableTokens
      ? await snapshotPrice(input.provider, input.model, input)
      : null;
  const snapshot =
    quoted && input.serviceTier === "flex" && !avoidedUsage
      ? atFlexTier(quoted)
      : quoted;
  const standardCost =
    snapshot?.amount ??
    (supportedComparison ? (input.standardCost ?? null) : null);
  const fallback: AiCostEvidence["standard"] =
    input.costEvidence?.standard ??
    (standardCost === null ? null : { source: "estimate" as const });
  const standard =
    snapshot?.evidence ??
    (standardCost === null || !fallback
      ? null
      : {
          ...fallback,
          pricingSource: fallback.pricingSource ?? ("caller" as const),
        });
  return {
    attempt: replayed ? 0 : (input.attempt ?? 1),
    ...accountAiUsage(
      { amount: standardCost, evidence: standard },
      {
        ...input.costEvidence,
        billingReason: reason,
        chargedCost: input.chargedCost,
        ...(snapshot && avoidedUsage ? { avoidedUsage } : {}),
      },
      input,
    ),
  };
}

/**
 * Ordinarily the answer returns while pricing and the queue send run
 * after the response inside a Worker request. Inside an Ask's producer the
 * row is priced at once and its charged cost becomes part of the Answer.
 */
export async function recordAiUsage(
  db: Database,
  input: RecordAiUsageInput,
  port: AiUsagePort = productionAiUsagePort,
): Promise<void> {
  const occurredAt = new Date();
  const eventId = input.eventId ?? crypto.randomUUID();
  const snapshot = port.snapshot ?? snapshotAiUsagePrice;
  const neuronsPerMillion =
    input.transport === "gateway" &&
    input.gatewayCacheStatus !== "hit" &&
    input.inputTokens != null &&
    input.inputTokens > 0
      ? workersAiNeuronsPerMillionInputTokens(input.model)
      : null;
  const workersAiNeurons =
    neuronsPerMillion !== null && input.inputTokens != null
      ? (input.inputTokens * neuronsPerMillion) / 1_000_000
      : null;
  const billing =
    workersAiNeurons !== null
      ? accountWorkersAiUsage(
          input,
          eventId,
          occurredAt,
          workersAiNeurons,
        ).then((accounted) => usageBilling(accounted, snapshot))
      : insideProduce()
        ? usageBilling(input, snapshot)
        : undefined;
  if (billing && insideProduce())
    recordProducedCost(billing.then((row) => row.chargedCost));
  const settle = async () => {
    const write = emitAiUsage(
      db,
      { ...input, eventId },
      occurredAt,
      port,
      billing,
    );
    await (input.transport === "chatgpt"
      ? Promise.all([write, notePlanOutcome(input, occurredAt)])
      : write);
  };
  if (port.beforeReturn) await settle();
  else await afterResponse(settle);
}

/**
 * Splits a Cloudflare Workers AI call between the shared 10,000-neuron daily
 * allowance and paid overage from the neurons the household egress object has
 * claimed today across all Workers AI models. Without a claim the row keeps
 * its unadjusted cost, so usage is never lost.
 */
async function accountWorkersAiUsage(
  input: RecordAiUsageInput,
  eventId: string,
  occurredAt: Date,
  neurons: number,
): Promise<RecordAiUsageInput> {
  try {
    const egress = getAiGatewayEgress(CUBBY_AI_GATEWAY_ID);
    if (!egress) throw new Error("AI_GATEWAY_EGRESS is unavailable");
    const { priorNeurons } = await egress.claimWorkersAiNeurons(
      // Workers AI's allowance resets at 00:00 UTC.
      occurredAt.toISOString().slice(0, 10),
      eventId,
      neurons,
    );
    const overage = Math.max(
      0,
      neurons - Math.max(0, WORKERS_AI_DAILY_INCLUDED_NEURONS - priorNeurons),
    );
    return {
      ...input,
      costEvidence: {
        standard: input.costEvidence?.standard ?? null,
        charged: { source: "estimate", pricingSource: "caller" },
        billingReason: overage > 0 ? "overage" : "included",
        adjustment: {
          chargedAmount: overage * WORKERS_AI_USD_PER_NEURON,
          description:
            "Estimated from Cubby's recorded Workers AI usage and the shared daily allowance",
        },
      },
    };
  } catch (error) {
    log.error("Workers AI usage accounting failed", {
      error: getErrorMessage(error),
    });
    return input;
  }
}

/** The plan Durable Object's availability reads the latest call's outcome. */
async function notePlanOutcome(input: RecordAiUsageInput, occurredAt: Date) {
  try {
    await noteChatGptPlanOutcome({
      occurredAtMs: occurredAt.getTime(),
      failure: input.failure ? input.failure : null,
    });
  } catch (error) {
    log.error("ChatGPT plan outcome was not recorded", {
      error: getErrorMessage(error),
    });
  }
}

async function emitAiUsage(
  db: Database,
  input: RecordAiUsageInput & { eventId: string },
  occurredAt: Date,
  port: AiUsagePort,
  billing?: ReturnType<typeof usageBilling>,
): Promise<void> {
  try {
    await port.emit(db, {
      version: 1,
      queueType: "telemetry",
      eventId: input.eventId,
      occurredAt: occurredAt.toISOString(),
      release: getSourceRelease().commit,
      type: "ai_usage",
      feature: input.feature,
      provider: input.provider,
      model: input.model,
      operation: input.operation,
      runId: input.runId,
      jobKind: input.jobKind ?? null,
      jobId: input.jobId ?? null,
      inputTokens: input.inputTokens ?? null,
      outputTokens: input.outputTokens ?? null,
      cacheReadTokens: input.cacheReadTokens ?? null,
      cacheWriteTokens: input.cacheWriteTokens ?? null,
      status: input.status ?? "succeeded",
      gatewayLogId: input.gatewayLogId ?? null,
      // Omitted unless set: the preceding consumer's strict schema rejects
      // the key, so a rollback drops only queued failures, not every row.
      ...(input.failure ? { failure: input.failure } : {}),
      durationMs: input.durationMs,
      cacheStatus: input.cacheStatus ?? null,
      applicationCacheStatus: input.applicationCacheStatus ?? null,
      transport: input.transport,
      entityKind: input.entity?.entityKind ?? null,
      entityId: input.entity?.entityId ?? null,
      ...(await (billing ??
        usageBilling(input, port.snapshot ?? snapshotAiUsagePrice))),
    });
  } catch (error) {
    if (port.beforeReturn) throw error;
    log.error("failed to record usage", {
      error: getErrorMessage(error),
    });
  }
}
