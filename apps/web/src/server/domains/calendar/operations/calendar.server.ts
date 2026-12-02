import { calendarContract } from "~/contracts/calendar.contract";
import { PiCohortEvidenceWait } from "~/server/db/pi-write-context";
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
      const { feed, inspection } = await (async () => {
        try {
          const feed = await calendarClient(context);
          return { feed, inspection: await feed.inspect() };
        } catch (cause) {
          throw new PiCohortEvidenceWait(
            "Waiting to read the CalDAV uncertain-write marker. Calendar feed availability reopens verification.",
            { cause },
          );
        }
      })();
      const marker = inspection.caldav?.uncertainWrites.find(
        (row) =>
          row.collection === input.collection &&
          row.filename === input.filename,
      );
      if (!marker)
        throw createAppError(
          "RUN_CONTROL_REFUSED",
          "The calendar feed has no matching uncertain write.",
        );
      if (!marker.shortcode) throw new PiCohortEvidenceWait(refusal);
      await assertPiRecordLeases(context.db, actor.runId, actor.userId, [
        {
          entity: input.collection === "meals" ? "meal" : "task",
          id: marker.shortcode,
        },
      ]);
      let verified = false;
      try {
        verified = await feed.verifyUncertainWrite(
          input.collection,
          input.filename,
          marker.shortcode,
          marker.startedAt,
        );
      } catch (cause) {
        throw new PiCohortEvidenceWait(refusal, { cause });
      }
      if (!verified) throw new PiCohortEvidenceWait(refusal);
    } else
      await (
        await calendarClient(context)
      ).clearUncertainWrite(input.collection, input.filename);
    return { cleared: true };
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
