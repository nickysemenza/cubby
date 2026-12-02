import type { RunId } from "@cubby/schemas/identifiers";
import {
  aiUsageTransport,
  type AiUsageTransport,
} from "@cubby/schemas/telemetry";
import { getErrorMessage } from "@cubby/shared";
import { VISION_DECISION_MODEL } from "@cubby/shared/ai/models";
import {
  atFlexTier,
  aiCostEvidenceSchema,
  accountAiUsage,
  type AiAvoidedUsage,
  type AiCostEvidence,
} from "@cubby/shared/ai/pricing";
import { createLogger } from "@cubby/worker-tracing";
import { scrubErrorMessage } from "@cubby/worker-tracing/scrub-error-message";
import { sql } from "drizzle-orm";

import { afterResponse, getSourceRelease } from "~/server/cf-env";
import type { Database } from "~/server/db";
import {
  repositoryQueries,
  repositoryTransactionDatabase,
} from "~/server/db/repository-access.boundary";
import {
  insideProduce,
  recordProducedCost,
} from "~/server/kernel/produce-ledger";
import { emitTelemetry } from "~/server/observability/telemetry";

import { snapshotAiUsagePrice } from "./pricing";

const log = createLogger("ai-usage");

export interface AiUsagePort {
  emit: typeof emitTelemetry;
  beforeReturn?: boolean;
  snapshot?: typeof snapshotAiUsagePrice;
}

/** Serial budgeted work needs its own spend visible before admitting the next call. */
export const inlineBudgetUsage: AiUsagePort = {
  beforeReturn: true,
  emit: async (db, event) => {
    const { persistTelemetryMessages } =
      await import("~/server/observability/telemetry-repo");
    await persistTelemetryMessages(db, [event]);
  },
};

const productionAiUsagePort: AiUsagePort = {
  emit: emitTelemetry,
  snapshot: snapshotAiUsagePrice,
};

// Open provider/model strings retain external extractor usage; the registry
// captures the standard quote, and supplied charged estimates keep their evidence.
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
  const quoted = avoidedUsage
    ? await snapshotPrice(input.provider, input.model, avoidedUsage)
    : supportedComparison && quotableTokens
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
  if (
    port === productionAiUsagePort &&
    input.transport === "gateway" &&
    input.model === VISION_DECISION_MODEL &&
    input.gatewayCacheStatus !== "hit" &&
    input.inputTokens != null &&
    input.inputTokens > 0
  ) {
    await recordWorkersAiUsage(db, input, input.inputTokens);
    return;
  }
  const billing = insideProduce()
    ? usageBilling(input, port.snapshot ?? snapshotAiUsagePrice)
    : undefined;
  if (billing) recordProducedCost(billing.then((row) => row.chargedCost));
  const write = emitAiUsage(db, input, port, billing);
  if (port.beforeReturn) await write;
  else await afterResponse(write);
}

// Cloudflare prices Clef at 21,818 neurons per million input tokens.
const CLEF_NEURONS_PER_TOKEN = 21_818 / 1_000_000;
const DAILY_INCLUDED_NEURONS = 10_000;
const USD_PER_NEURON = 0.011 / 1_000;

/** Estimate the included and overage shares from the account usage Cubby can observe. */
async function recordWorkersAiUsage(
  db: Database,
  input: RecordAiUsageInput,
  tokens: number,
) {
  try {
    await repositoryTransactionDatabase(db, async (tx) => {
      const q = repositoryQueries(tx);
      await q.execute(
        sql`SELECT pg_advisory_xact_lock(hashtextextended('workers-ai-usage', 0))`,
      );
      const { rows } = await q.execute<{ tokens: number }>(sql`
        SELECT coalesce(sum("inputTokens"), 0)::double precision AS tokens
        FROM "AiUsage"
        WHERE model = ${VISION_DECISION_MODEL} AND transport = ${aiUsageTransport.enum.gateway}
          AND "createdAt" >= date_trunc(${"day"}, now() AT TIME ZONE 'UTC')
          AND ("costEvidence"->>'billingReason') IS DISTINCT FROM ${aiCostEvidenceSchema.shape.billingReason.enum.cache}`);
      const prior = (rows[0]?.tokens ?? 0) * CLEF_NEURONS_PER_TOKEN;
      const current = tokens * CLEF_NEURONS_PER_TOKEN;
      const overage = Math.max(
        0,
        current - Math.max(0, DAILY_INCLUDED_NEURONS - prior),
      );
      const accounted: RecordAiUsageInput = {
        ...input,
        costEvidence: {
          standard: input.costEvidence?.standard ?? null,
          charged: { source: "estimate", pricingSource: "caller" },
          billingReason: overage ? "overage" : "included",
          adjustment: {
            chargedAmount: overage * USD_PER_NEURON,
            description:
              "Estimated from Cubby's recorded Workers AI usage and the shared daily allowance",
          },
        },
      };
      const billing = usageBilling(accounted, snapshotAiUsagePrice);
      if (insideProduce())
        recordProducedCost(billing.then((row) => row.chargedCost));
      await emitAiUsage(tx, accounted, inlineBudgetUsage, billing);
    });
  } catch (error) {
    log.error("Workers AI usage accounting failed", { error });
  }
}

async function emitAiUsage(
  db: Database,
  input: RecordAiUsageInput,
  port: AiUsagePort,
  billing?: ReturnType<typeof usageBilling>,
): Promise<void> {
  try {
    await port.emit(db, {
      version: 1,
      queueType: "telemetry",
      eventId: input.eventId ?? crypto.randomUUID(),
      occurredAt: new Date().toISOString(),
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
      ...(input.failure ? { failure: scrubErrorMessage(input.failure) } : {}),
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
