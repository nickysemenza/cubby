import { calendarContract } from "~/contracts/calendar.contract";
import {
  getCalendarRange,
  getCalendarSchedule,
} from "~/server/domains/calendar/repo/calendar";
import {
  calendarFeedOrigin,
  calendarFeedStateFor,
} from "~/server/domains/calendar/repo/client";
import { createAppError } from "~/server/errors/app-error";
import { readPublicEntityRows } from "~/server/generic/derived/service/public-read";
import { implementOperationDomain } from "~/server/operation-runtime/operation-domain.server";

/** The Durable Object retains protocol state and owns each awaited write's
 * commit boundary; every action first resolves that per-origin client. */
const calendarClient = (context: { headers: Headers }) =>
  calendarFeedStateFor(
    calendarFeedOrigin(context.headers) ?? "http://localhost:3000",
  );

export const calendarHandlers = implementOperationDomain(calendarContract, {
  range: (context, input) => getCalendarRange(context.db, input),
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
  getCredential: async (context) =>
    (await calendarClient(context)).getCalendarCredential(
      context.actorContext.userId,
    ),
  inspectFeed: async (context) => (await calendarClient(context)).inspect(),
  clearUncertainWrite: async (context, input) => {
    const actor = context.actorContext;
    if (actor.runId) {
      const { assertPiRecordLeases } =
        await import("~/server/domains/run/repo/member-session");
      const refusal =
        "Waiting for the matching CalDAV commit receipt. Calendar publication rechecks it when the feed refreshes.";
      if (!input.record)
        throw createAppError(
          "RUN_CONTROL_REFUSED",
          "Select the calendar record held by this Run.",
        );
      await assertPiRecordLeases(context.db, actor.runId, actor.userId, [
        {
          entity: input.collection === "meals" ? "meal" : "task",
          id: input.record,
        },
      ]);
      const unavailable =
        "Waiting to read the CalDAV uncertain-write marker. Calendar feed availability reopens verification.";
      const feed = await calendarClient(context).catch(() => null);
      const inspection = await feed?.inspect().catch(() => null);
      if (!feed || !inspection?.caldav?.ready)
        return { cleared: false as const, waitingFor: unavailable };
      const marker = inspection.caldav.uncertainWrites.find(
        (row) =>
          row.collection === input.collection &&
          row.filename === input.filename,
      );
      if (!marker || (marker.shortcode && marker.shortcode !== input.record))
        throw createAppError(
          "RUN_CONTROL_REFUSED",
          "The calendar marker does not match the leased record.",
        );
      if (!marker.shortcode)
        return { cleared: false as const, waitingFor: refusal };
      const verified = await feed
        .verifyUncertainWrite(
          input.collection,
          input.filename,
          marker.shortcode,
          marker.startedAt,
        )
        .catch(() => false);
      if (!verified) return { cleared: false as const, waitingFor: refusal };
    } else
      await (
        await calendarClient(context)
      ).clearUncertainWrite(input.collection, input.filename);
    return { cleared: true as const };
  },
  rotateFeed: async (context) => ({
    token: await (await calendarClient(context)).rotate(),
  }),
  rotateCredential: async (context) =>
    (await calendarClient(context)).rotateCalendarCredential(
      context.actorContext.userId,
    ),
  revokeCredential: async (context) => {
    await (
      await calendarClient(context)
    ).revokeCalendarCredential(context.actorContext.userId);
    return { revoked: true };
  },
});
