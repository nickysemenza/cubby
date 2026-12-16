import { executionWaitReason } from "@cubby/schemas/execution";
import type { AiBudgetStatus } from "@cubby/schemas/mail-import-settings";
import { AI_MODELS, aiProviderSchema } from "@cubby/schemas/values/ai/models";
import { aiCostEvidenceSchema } from "@cubby/schemas/values/ai/pricing";
import { and, gte, inArray, sql } from "drizzle-orm";

import { findErrorCause } from "~/lib/error-diagnostics";
import type { UnparsedError } from "~/lib/error-utils";
import { paidFundingRefusal } from "~/server/ai/funding-refusal";
import type { Database } from "~/server/db";
import { getDb } from "~/server/db/helpers/core";
import { aiUsage } from "~/server/db/schema";
import { WorkDeferredError } from "~/server/errors/work-errors";

import { aiBudgetWindow, fundingResumeAt } from "./budget-window";
import { planPauseRefusal } from "./funding-sources";

/**
 * Frontier chat-model spend per fixed six-hour UTC window (ADR 0027), for
 * diagnostics: no source has a household spend limit. Work runs the funding
 * ladder until every source refuses; only provider refusals make it wait.
 */
/** Chat models, which spend household credit under ADR 0027. */
const FRONTIER_MODELS: readonly string[] = Object.entries(AI_MODELS)
  .filter(([, model]) => model.role === "chat")
  .map(([id]) => id);
const aiBudgetCovers = (model: string) => FRONTIER_MODELS.includes(model);

/**
 * The funding ladder is exhausted: every source refused, the paid rung
 * included. It is the one funding wait every Job, drain and Run step
 * recognizes, resuming at {@link fundingResumeAt} without spending an attempt.
 */
export class AiBudgetExhaustedError extends WorkDeferredError {
  constructor(
    readonly status: AiBudgetStatus,
    message = `Every AI funding source refused; work resumes at ${status.windowEnd}.`,
  ) {
    super(
      message,
      fundingResumeAt(status.windowEnd),
      executionWaitReason.enum.ai_funding_window,
    );
    this.name = "AiBudgetExhaustedError";
  }
}

/** The funding wait anywhere in a failure's cause chain, if it has one. */
export const findFundingWait = (error: UnparsedError) =>
  findErrorCause(
    error,
    (cause): cause is WorkDeferredError =>
      cause instanceof WorkDeferredError &&
      cause.reason === executionWaitReason.enum.ai_funding_window,
  );

const billingReason = aiCostEvidenceSchema.shape.billingReason.enum;
const creditUsageRow = sql`${aiUsage.costEvidence}->>'billingReason' = ${billingReason.subscriber_credit}`;
const planUsageRow = sql`${aiUsage.costEvidence}->>'billingReason' = ${billingReason.plan}`;

/** Spend reads the `AiUsage` ledger, which the telemetry queue writes after each call. */
export async function readAiBudget(
  db: Database,
  now = new Date(),
): Promise<AiBudgetStatus> {
  const window = aiBudgetWindow(now);
  const [row] = await getDb(db)
    .select({
      credit: sql<number>`COALESCE(sum(${aiUsage.standardCost}) FILTER (WHERE ${creditUsageRow} AND ${aiUsage.provider} = ${aiProviderSchema.enum.anthropic}), 0)::double precision`,
      openaiCredit: sql<number>`COALESCE(sum(${aiUsage.standardCost}) FILTER (WHERE ${creditUsageRow} AND ${aiUsage.provider} = ${aiProviderSchema.enum.openai}), 0)::double precision`,
      plan: sql<number>`COALESCE(sum(${aiUsage.standardCost}) FILTER (WHERE ${planUsageRow}), 0)::double precision`,
      paid: sql<number>`COALESCE(sum(COALESCE(${aiUsage.chargedCost}, ${aiUsage.standardCost}, 0)) FILTER (WHERE (${creditUsageRow}) IS NOT TRUE), 0)::double precision`,
    })
    .from(aiUsage)
    .where(
      and(
        gte(aiUsage.createdAt, window.start),
        inArray(aiUsage.model, [...FRONTIER_MODELS]),
      ),
    );
  return {
    windowStart: window.start.toISOString(),
    windowEnd: window.end.toISOString(),
    credit: { spentUsd: Math.max(0, row?.credit ?? 0) },
    openaiCredit: { spentUsd: Math.max(0, row?.openaiCredit ?? 0) },
    plan: { spentUsd: Math.max(0, row?.plan ?? 0) },
    paid: { spentUsd: Math.max(0, row?.paid ?? 0) },
  };
}

/**
 * A funding stop names its source, why it refused and when the Run retries,
 * keeping the provider's raw text. `<why>` is a missing BYOK credential or an
 * empty AI Gateway balance; a stop the paid rung did not refuse is the
 * provider credit that ended the ladder.
 */
export function paidFundingStopMessage(raw: string, status: AiBudgetStatus) {
  const kind = paidFundingRefusal(raw)?.kind;
  const why =
    kind === "byok_missing"
      ? "the AI Gateway has no BYOK credential"
      : kind === "gateway_balance_empty"
        ? "AI Gateway balance empty"
        : "exhausted provider credit balance";
  return `Paid models unavailable: ${why} (${raw.trim()}); retrying at ${status.windowEnd}.`;
}

/**
 * Plan admission: a recorded quota refusal holds the ChatGPT plan until its
 * probe deadline, so a frontier call skips it without sending. The returned
 * refusal advances the funding ladder. A supplied preflight owns the check.
 */
export function withPlanAvailability<R>(
  db: Database | undefined,
  call: { model: string },
  preflight: ((request: R) => Promise<string | null>) | undefined,
): ((request: R) => Promise<string | null>) | undefined {
  if (preflight || !db || !aiBudgetCovers(call.model)) return preflight;
  return () => planPauseRefusal();
}
