import { coachingContract } from "~/domains/coaching/coaching.contract";
import { createDefaultCoachingService } from "~/domains/coaching/server/service/coaching.service";
import { implementOperationDomain } from "~/server/operation-runtime/operation-domain.server";

export const coachingHandlers = implementOperationDomain(coachingContract, {
  getOverview: (context, input) =>
    createDefaultCoachingService(context.db, context.usdaClient).getOverview(
      context.actorContext,
      input,
    ),
  getProgram: (context, input) =>
    createDefaultCoachingService(context.db, context.usdaClient).getProgram(
      context.actorContext,
      input,
    ),
  saveProgram: (context, input) =>
    createDefaultCoachingService(context.db, context.usdaClient).saveProgram(
      context.actorContext,
      input,
    ),
  listDayReviews: (context, input) =>
    createDefaultCoachingService(context.db, context.usdaClient).listDayReviews(
      context.actorContext,
      input,
    ),
  saveDayReview: (context, input) =>
    createDefaultCoachingService(context.db, context.usdaClient).saveDayReview(
      context.actorContext,
      input,
    ),
  clearDayReview: (context, input) =>
    createDefaultCoachingService(context.db, context.usdaClient).clearDayReview(
      context.actorContext,
      input,
    ),
  previewCheckIn: (context, input) =>
    createDefaultCoachingService(context.db, context.usdaClient).previewCheckIn(
      context.actorContext,
      input,
    ),
  decideCheckIn: (context, input) =>
    createDefaultCoachingService(context.db, context.usdaClient).decideCheckIn(
      context.actorContext,
      input,
    ),
  listCheckIns: (context, input) =>
    createDefaultCoachingService(context.db, context.usdaClient).listCheckIns(
      context.actorContext,
      input,
    ),
  recompute: (context, input) =>
    createDefaultCoachingService(context.db, context.usdaClient).recompute(
      context.actorContext,
      input,
    ),
  readSummary: (context, input) =>
    createDefaultCoachingService(context.db, context.usdaClient).readSummary(
      context.actorContext,
      input,
    ),
  readHistory: (context, input) =>
    createDefaultCoachingService(context.db, context.usdaClient).readHistory(
      context.actorContext,
      input,
    ),
  upsertHistoryBatch: (context, input) =>
    createDefaultCoachingService(
      context.db,
      context.usdaClient,
    ).upsertHistoryBatch(context.actorContext, input),
  deleteHistoryBatch: (context, input) =>
    createDefaultCoachingService(
      context.db,
      context.usdaClient,
    ).deleteHistoryBatch(context.actorContext, input),
});
