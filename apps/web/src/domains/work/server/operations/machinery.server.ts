import { healthDigest } from "@cubby/schemas/observability";

import {
  answerNeedsYouCluster,
  answerNeedsYouQuestion,
} from "~/domains/needs-you/server/repo/answer-needs-you";
import { readNeedsYouQuestions } from "~/domains/needs-you/server/repo/read-needs-you";
import { memberPulse } from "~/domains/observability/server/operations/observability.server";
import { answerRepairQuestion } from "~/domains/retailer-capture/server/operations/answer-repair-question";
import { machineryContract } from "~/domains/work/machinery.contract";
import { runBackgroundWorkNow } from "~/domains/work/server/repo/background-work-control";
import { readBackgroundWork } from "~/domains/work/server/repo/background-work-read";
import { readScheduledJobs } from "~/domains/work/server/repo/scheduled-jobs";
import { runScheduledJobNow } from "~/domains/work/server/service/run-scheduled-job-now";
import { createAppError } from "~/server/errors/app-error";
import {
  workRead,
  workReadFailure,
} from "~/server/generic/work-queue/repo/work-read";
import { implementOperationDomain } from "~/server/operation-runtime/operation-domain.server";

/** A summary read defaults to Today's handful of clusters. */
const SUMMARY_LIMIT = 5;

function memberRequired(message: string) {
  return createAppError("HOUSEHOLD_MEMBER_REQUIRED", message);
}

export const machineryHandlers = implementOperationDomain(machineryContract, {
  healthDigest: async (ctx) => healthDigest.parse(await memberPulse(ctx)),
  scheduledJobs: (context) =>
    workRead(context.db, (db) => readScheduledJobs(db)),
  backgroundWork: (context, input) =>
    workRead(context.db, async (db) => {
      try {
        return await readBackgroundWork(db, context.actorContext, {
          ...input,
          summary: !input.groupKey && !input.itemId,
        });
      } catch (error) {
        const partialReason =
          error instanceof Error ? workReadFailure(error) : null;
        if (!partialReason) throw error;
        return {
          observedAt: new Date().toISOString(),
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
  runScheduledJobNow: (context, input) =>
    runScheduledJobNow(context.db, context.actorContext, input.jobKey),
  needsYou: async (context, input) => {
    const memberPartyId = (await context.currentParty())?.id ?? null;
    return readNeedsYouQuestions(context.db, {
      memberPartyId,
      questionId: input.questionId,
      clusterKey: input.clusterKey ?? null,
      urgency: input.urgency ?? null,
      domain: input.domain ?? null,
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
      {
        memberPartyId: party.id,
        answer: (tx, row) =>
          answerRepairQuestion(
            tx,
            context.actorContext,
            party,
            row,
            input.actionIds ?? [input.actionId],
          ),
      },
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
    const { domain, ...answer } = input;
    return answerNeedsYouCluster(
      context.db,
      context.actorContext,
      { memberPartyId: party.id, domain },
      answer,
    );
  },
});
