import { coachingContract } from "~/domains/coaching/coaching.contract";
import { createDefaultCoachingService } from "~/domains/coaching/server/service/coaching.service";
import { implementOperationDomain } from "~/server/operation-runtime/operation-domain.server";
import type { AuthenticatedOperationContext } from "~/server/operation-runtime/operation.server";

const coachingService = (context: AuthenticatedOperationContext) =>
  createDefaultCoachingService(context.db, context.usdaClient);

export const coachingHandlers = implementOperationDomain(coachingContract, {
  getOverview: (context, input) =>
    coachingService(context).getOverview(context.actorContext, input),
  getProgram: (context, input) =>
    coachingService(context).getProgram(context.actorContext, input),
  saveProgram: (context, input) =>
    coachingService(context).saveProgram(context.actorContext, input),
  listDayReviews: (context, input) =>
    coachingService(context).listDayReviews(context.actorContext, input),
  saveDayReview: (context, input) =>
    coachingService(context).saveDayReview(context.actorContext, input),
  clearDayReview: (context, input) =>
    coachingService(context).clearDayReview(context.actorContext, input),
  previewCheckIn: (context, input) =>
    coachingService(context).previewCheckIn(context.actorContext, input),
  decideCheckIn: (context, input) =>
    coachingService(context).decideCheckIn(context.actorContext, input),
  listCheckIns: (context, input) =>
    coachingService(context).listCheckIns(context.actorContext, input),
  recompute: (context, input) =>
    coachingService(context).recompute(context.actorContext, input),
  readSummary: (context, input) =>
    coachingService(context).readSummary(context.actorContext, input),
  readHistory: (context, input) =>
    coachingService(context).readHistory(context.actorContext, input),
  upsertHistoryBatch: (context, input) =>
    coachingService(context).upsertHistoryBatch(context.actorContext, input),
  deleteHistoryBatch: (context, input) =>
    coachingService(context).deleteHistoryBatch(context.actorContext, input),
});
