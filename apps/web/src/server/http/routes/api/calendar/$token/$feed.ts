import { externalCalendarFeedStateFor } from "~/domains/calendar/server/repo/client";
import { createCalendarFeedHandler } from "~/domains/calendar/server/service/feed";
import type { ServerRouteHandlers } from "~/server/http/routes/route-types";

/**
 * Published iCalendar feed: /api/calendar/<token>/<feed>.ics
 *
 * The `.ics` suffix needs no `[.]` escape in the filename: a dynamic segment
 * captures the dot, so `$feed` arrives as the literal "meals.ics".
 */

const handler = createCalendarFeedHandler((origin) =>
  externalCalendarFeedStateFor(origin),
);

export const handlers: ServerRouteHandlers<"/api/calendar/$token/$feed"> = {
  GET: handler,
  HEAD: handler,
};
