import { executionWaitReason } from "@cubby/schemas/execution";
import type { AiBudgetStatus } from "@cubby/schemas/mail-import-settings";
import {
  CREDIT_SOURCE_IDS,
  creditProvider,
} from "@cubby/schemas/values/ai/funding";
import { supportedChatModelSchema } from "@cubby/schemas/values/ai/models";
import { aiCostEvidenceSchema } from "@cubby/schemas/values/ai/pricing";
import { mapRecord } from "@cubby/schemas/values/record";
import { and, gte, inArray, sql } from "drizzle-orm";

import { findErrorCause } from "~/lib/error-diagnostics";
import type { UnparsedError } from "~/lib/error-utils";
import type { Database } from "~/server/db";
import { getDb } from "~/server/db/helpers/core";
import { aiUsage } from "~/server/db/schema";
import { WorkDeferredError } from "~/server/errors/work-errors";

import { aiBudgetWindow, fundingResumeAt } from "./budget-window";
import { planPauseRefusal } from "./funding-sources";

/**
 * The funding ladder is exhausted: every included funding source refused. It
 * is the one funding wait every Job, drain and Run step recognizes, resuming
 * at {@link fundingResumeAt} without spending an attempt.
 */
export class AiBudgetExhaustedError extends WorkDeferredError {
  constructor(
    windowEnd: Date,
    message = `Every AI funding source refused; work resumes at ${fundingResumeAt(windowEnd).toISOString()}.`,
  ) {
    super(
      message,
      fundingResumeAt(windowEnd),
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

/** Chat-model spend from the `AiUsage` ledger for the six-hour window (ADR 0045). */
export async function readAiBudget(
  db: Database,
  now = new Date(),
): Promise<AiBudgetStatus> {
  const window = aiBudgetWindow(now);
  const [row] = await getDb(db)
    .select({
      ...mapRecord(
        CREDIT_SOURCE_IDS,
        (id) =>
          sql<number>`COALESCE(sum(${aiUsage.standardCost}) FILTER (WHERE ${creditUsageRow} AND ${aiUsage.provider} = ${creditProvider(id)}), 0)::double precision`,
      ),
      plan: sql<number>`COALESCE(sum(${aiUsage.standardCost}) FILTER (WHERE ${planUsageRow}), 0)::double precision`,
    })
    .from(aiUsage)
    .where(
      and(
        gte(aiUsage.createdAt, window.start),
        inArray(aiUsage.model, supportedChatModelSchema.options),
      ),
    );
  return {
    windowStart: window.start.toISOString(),
    windowEnd: window.end.toISOString(),
    ...mapRecord(CREDIT_SOURCE_IDS, (id) => ({
      spentUsd: Math.max(0, row?.[id] ?? 0),
    })),
    plan: { spentUsd: Math.max(0, row?.plan ?? 0) },
  };
}

/**
 * A funding stop preserves the terminal refusal text and reports when the
 * waiting Run or Job retries.
 */
export function fundingStopMessage(raw: string, windowEnd: Date) {
  return `AI funding unavailable: every eligible funding source refused (${raw.trim()}); retrying at ${fundingResumeAt(windowEnd).toISOString()}.`;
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
  if (
    preflight ||
    !db ||
    !supportedChatModelSchema.safeParse(call.model).success
  )
    return preflight;
  return () => planPauseRefusal();
}
