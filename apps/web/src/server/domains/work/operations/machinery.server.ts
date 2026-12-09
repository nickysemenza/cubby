import { drainProgress } from "@cubby/schemas/kernel/background-work";
import { healthDigest } from "@cubby/schemas/observability";

import { machineryContract } from "~/contracts/machinery.contract";
import {
  answerNeedsYouCluster,
  answerNeedsYouQuestion,
} from "~/server/domains/needs-you/repo/answer-needs-you";
import { readNeedsYouQuestions } from "~/server/domains/needs-you/repo/read-needs-you";
import { memberPulse } from "~/server/domains/observability/operations/observability.server";
import { runBackgroundWorkNow } from "~/server/domains/work/repo/background-work-control";
import { readBackgroundWork } from "~/server/domains/work/repo/background-work-read";
import { readScheduledJobs } from "~/server/domains/work/repo/scheduled-jobs";
import { createAppError } from "~/server/errors/app-error";
import {
  workRead,
  workReadFailure,
} from "~/server/generic/work-queue/repo/work-read";
import { retryDoCall } from "~/server/lib/do-retry";
import { getHouseholdMachineryStub } from "~/server/machinery/client";
import { implementOperationDomain } from "~/server/operation-runtime/operation-domain.server";

/** A summary read defaults to Today's handful of clusters. */
const SUMMARY_LIMIT = 5;

async function readMachineryDrainProgress() {
  const stub = getHouseholdMachineryStub();
  if (!stub) return null;
  try {
    const state = await retryDoCall(() => stub.drainProgress(), {
      maxAttempts: 2,
    });
    if (!state) return null;
    const parsed = drainProgress.safeParse(state);
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

function memberRequired(message: string) {
  return createAppError("HOUSEHOLD_MEMBER_REQUIRED", message);
}

export const machineryHandlers = implementOperationDomain(machineryContract, {
  healthDigest: async (ctx) => healthDigest.parse(await memberPulse(ctx)),
  scheduledJobs: (context) =>
    workRead(context.db, (db) => readScheduledJobs(db)),
  backgroundWork: (context, input) =>
    workRead(context.db, async (db) => {
      const drain =
        !input.groupKey && !context.actorContext.agentId?.startsWith("pi:")
          ? await readMachineryDrainProgress()
          : undefined;
      try {
        const snapshot = await readBackgroundWork(db, context.actorContext, {
          ...input,
          summary: !input.groupKey && !input.itemId,
        });
        return drain === undefined ? snapshot : { ...snapshot, drain };
      } catch (error) {
        const partialReason =
          error instanceof Error ? workReadFailure(error) : null;
        if (!partialReason) throw error;
        return {
          observedAt: new Date().toISOString(),
          ...(drain === undefined ? {} : { drain }),
          items: [],
          groups: [],
          nextRelevantAt: null,
          nextCursor: null,
          groupKey: input.groupKey,
          partialReason,
        };
      }
    }),
  runNow: (context, input) =>
    runBackgroundWorkNow(context.db, context.actorContext, input.itemId),
  needsYou: async (context, input) => {
    const memberPartyId = (await context.currentParty())?.id ?? null;
    return readNeedsYouQuestions(context.db, {
      memberPartyId,
      clusterKey: input.clusterKey ?? null,
      limit: input.limit ?? (input.summary ? SUMMARY_LIMIT : undefined),
      offset: input.offset,
    });
  },
  decide: async (context, input) => {
    const party = context.actorContext.runId
      ? null
      : await context.currentParty();
    if (!party)
      throw memberRequired("A household member must answer this question.");
    const result = await answerNeedsYouQuestion(
      context.db,
      context.actorContext,
      input,
    );
    return {
      questionId: result.questionId,
      actionId: result.actionId,
      ...(result.notice ? { notice: result.notice } : {}),
    };
  },
  decideCluster: async (context, input) => {
    const party = context.actorContext.runId
      ? null
      : await context.currentParty();
    if (!party)
      throw memberRequired(
        "A household member must answer a Needs you cluster.",
      );
    return answerNeedsYouCluster(context.db, context.actorContext, input);
  },
});
