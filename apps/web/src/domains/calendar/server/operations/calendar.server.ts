import type { LedgerPartyShortcode } from "@cubby/schemas/identifiers";
import type { OrderScope } from "@cubby/schemas/values/filter";

import { calendarContract } from "~/domains/calendar/calendar.contract";
import {
  getCalendarDetail,
  getCalendarOverview,
  getCalendarRange,
  getCalendarSchedule,
  getCalendarTimeline,
} from "~/domains/calendar/server/repo/calendar";
import {
  calendarFeedOrigin,
  calendarFeedStateFor,
} from "~/domains/calendar/server/repo/client";
import {
  discoverGoogleCalendars,
  listGoogleCalendars,
  syncGoogleCalendars,
  updateGoogleCalendar,
} from "~/domains/calendar/server/repo/google-calendar-sync";
import { resolveTargetMemberLogin } from "~/domains/ledger-party/server/repo/target-member";
import { createAppError } from "~/server/errors/app-error";
import { readPublicEntityRows } from "~/server/generic/derived/service/public-read";
import { isDirectMember } from "~/server/lib/member-actor";
import { implementOperationDomain } from "~/server/operation-runtime/operation-domain.server";

/** The Durable Object retains protocol state and owns each awaited write's
 * commit boundary; every action first resolves that per-origin client. */
const calendarClient = (context: { headers: Headers }) =>
  calendarFeedStateFor(
    calendarFeedOrigin(context.headers) ?? "http://localhost:3000",
  );

const ordersMember = async (
  context: {
    currentParty: () => Promise<{ shortcode: LedgerPartyShortcode } | null>;
  },
  orders?: OrderScope,
): Promise<LedgerPartyShortcode | null> =>
  orders === "mine"
    ? ((await context.currentParty())?.shortcode ?? null)
    : null;

export const calendarHandlers = implementOperationDomain(calendarContract, {
  range: async (context, input) =>
    getCalendarRange(context.db, input, {
      signal: context.signal,
      member: await ordersMember(context, input.orders),
    }),
  overview: async (context, input) =>
    getCalendarOverview(context.db, input, {
      signal: context.signal,
      member: await ordersMember(context, input.orders),
    }),
  detail: async (context, input) =>
    getCalendarDetail(context.db, input, {
      signal: context.signal,
      member: await ordersMember(context, input.parent.orders),
    }),
  timeline: (context, input) =>
    getCalendarTimeline(context.db, input, { signal: context.signal }),
  schedule: async (context, input) => {
    const result = await getCalendarSchedule(context.db, input);
    const [tasks, plantings] = await Promise.all([
      readPublicEntityRows({
        db: context.db,
        entity: "task",
        projection: "detail",
        rows: result.tasks,
      }),
      readPublicEntityRows({
        db: context.db,
        entity: "planting",
        projection: "detail",
        rows: result.plantings,
      }),
    ]);
    return { tasks, plantings };
  },
  getFeed: async (context) => ({
    token: await (await calendarClient(context)).getToken(),
  }),
  getCredential: async (context, input) => {
    const userId = input?.member
      ? (await resolveTargetMemberLogin(context, input.member)).userId
      : context.actorContext.userId;
    return (await calendarClient(context)).getCalendarCredential(userId);
  },
  inspectFeed: async (context) => (await calendarClient(context)).inspect(),
  clearUncertainWrite: async (context, input) => {
    if (context.actorContext.runId)
      throw createAppError(
        "RUN_CONTROL_REFUSED",
        "Calendar verification requires a Member session.",
      );
    await (
      await calendarClient(context)
    ).clearUncertainWrite(input.collection, input.filename);
    return { cleared: true as const };
  },
  listGoogleCalendars: (context) =>
    listGoogleCalendars(context.db, context.actorContext.userId),
  listEditableGoogleCalendars: (context) =>
    listGoogleCalendars(context.db, context.actorContext.userId, {
      allowCrossMemberManage: isDirectMember(context.actorContext),
    }),
  discoverGoogleCalendars: async (context, input) => {
    const targetUserId = input?.member
      ? (await resolveTargetMemberLogin(context, input.member)).userId
      : context.actorContext.userId;
    return discoverGoogleCalendars(
      context.db,
      targetUserId,
      context.actorContext.userId,
      { allowCrossMemberManage: isDirectMember(context.actorContext) },
    );
  },
  updateGoogleCalendar: (context, input) =>
    updateGoogleCalendar(context.db, context.actorContext.userId, input, {
      allowCrossMemberManage: isDirectMember(context.actorContext),
    }),
  refreshStale: async (context, input) => {
    const { changed } = await syncGoogleCalendars(context.db, {
      trigger: "stale",
      sourceIds: input.sourceIds,
      userId: context.actorContext.userId,
      budgetMs: 25_000,
    });
    return { changed };
  },
  syncGoogle: async (context, input) => {
    const { results } = await syncGoogleCalendars(context.db, {
      trigger: "manual",
      full: input.full,
      sourceIds: input.sourceIds,
      // Always scoped to the viewer's own Google accounts: a named source on
      // another member's account is skipped. Household-wide passes run only
      // from the scheduler.
      userId: context.actorContext.userId,
      force: true,
      budgetMs: 25_000,
    });
    return { results };
  },
  rotateFeed: async (context) => ({
    token: await (await calendarClient(context)).rotate(),
  }),
  rotateCredential: async (context, input) => {
    const userId = input?.member
      ? (await resolveTargetMemberLogin(context, input.member)).userId
      : context.actorContext.userId;
    return (await calendarClient(context)).rotateCalendarCredential(userId);
  },
  revokeCredential: async (context, input) => {
    const userId = input?.member
      ? (await resolveTargetMemberLogin(context, input.member)).userId
      : context.actorContext.userId;
    await (await calendarClient(context)).revokeCalendarCredential(userId);
    return { revoked: true };
  },
});
