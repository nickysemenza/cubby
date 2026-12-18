import { outingShortcode } from "@cubby/schemas/identifiers";
import type { PlotEventsInput, PlotEventsOutput } from "@cubby/schemas/plot";
import { and, asc, eq, gte, isNull, lte, or } from "drizzle-orm";

import { currentMemberLedgerParty } from "~/domains/ledger-party/server/repo/current-member-party";
import { getDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import {
  ledgerParty,
  outing,
  outingAttendance,
  outingSet,
  outingSetAttendance,
} from "~/server/db/schema";
import type { AuthenticatedOperationContext } from "~/server/operation-runtime/operation.server";

export async function executePlotEvents(
  context: AuthenticatedOperationContext,
  input: PlotEventsInput,
): Promise<PlotEventsOutput> {
  const member =
    input.member ??
    (await currentMemberLedgerParty(context.db, context.actorContext))
      ?.shortcode;
  if (!member) return { events: [] };
  const db = getDb(context.db);
  const memberScope = and(
    eq(ledgerParty.shortcode, member),
    eq(ledgerParty.kind, "member"),
    notDeleted(ledgerParty),
  );
  const inRange = and(
    notDeleted(outing),
    lte(outing.startDate, input.dateTo),
    or(
      gte(outing.endDate, input.dateFrom),
      and(isNull(outing.endDate), gte(outing.startDate, input.dateFrom)),
    ),
  );
  const columns = {
    outingId: outing.shortcode,
    name: outing.name,
    kind: outing.kind,
    start: outing.startDate,
    end: outing.endDate,
  };
  const attended = await db
    .select(columns)
    .from(outing)
    .innerJoin(
      outingAttendance,
      and(
        eq(outing.id, outingAttendance.outingId),
        notDeleted(outingAttendance),
      ),
    )
    .innerJoin(ledgerParty, eq(ledgerParty.id, outingAttendance.ledgerPartyId))
    .where(and(memberScope, inRange))
    .orderBy(asc(outing.startDate), asc(outing.id));
  // Seeing one set proves a visit without implying attendance on all festival days.
  const sets = await db
    .selectDistinct({ ...columns, date: outingSet.date })
    .from(outing)
    .innerJoin(
      outingSet,
      and(eq(outing.id, outingSet.outingId), notDeleted(outingSet)),
    )
    .innerJoin(
      outingSetAttendance,
      and(
        eq(outingSet.id, outingSetAttendance.outingSetId),
        notDeleted(outingSetAttendance),
      ),
    )
    .innerJoin(
      ledgerParty,
      eq(ledgerParty.id, outingSetAttendance.ledgerPartyId),
    )
    .where(and(memberScope, inRange))
    .orderBy(asc(outingSet.date));
  type Event = PlotEventsOutput["events"][number];
  const events = new Map<Event["outingId"], Event>();
  function include(record: (typeof attended)[number]) {
    const outingId = outingShortcode.parse(record.outingId);
    const value: Event = events.get(outingId) ?? {
      ...record,
      outingId,
      end: record.end ?? record.start,
      attendedSetDates: [],
    };
    events.set(value.outingId, value);
    return value;
  }
  for (const event of attended) include(event);
  for (const { date, ...event } of sets)
    include(event).attendedSetDates.push(date);
  return {
    events: [...events.values()].sort(
      (a, b) => a.start.localeCompare(b.start) || a.name.localeCompare(b.name),
    ),
  };
}
