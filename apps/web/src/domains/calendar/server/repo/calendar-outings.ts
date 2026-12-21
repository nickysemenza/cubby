import type { CalendarRangeInput } from "@cubby/schemas/calendar";
import type { RawCalendarItem } from "@cubby/schemas/calendar-raw-read";
import {
  type LedgerPartyShortcode,
  parseShortcodeFor,
} from "@cubby/schemas/identifiers";
import { and, asc, eq, gte, inArray, lte, sql, type SQL } from "drizzle-orm";

import { shiftPlainDate } from "~/lib/household-date";
import type { Database } from "~/server/db";
import { getDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import {
  ledgerParty,
  outing,
  outingAttendance,
  outingSet,
  place,
} from "~/server/db/schema";

/**
 * Load Outings whose inclusive local date span `[startDate, endDate ?? startDate]`
 * overlaps the calendar window `[input.startDate, endInclusive]`, converting each
 * span to half-open `[startDate, shiftPlainDate(endDate ?? startDate, 1))`.
 */
export async function loadCalendarOutingItems(
  db: Database,
  input: CalendarRangeInput,
  endInclusive: string,
  sourceCondition?: SQL,
  page?: { limit: number; offset: number },
): Promise<{ items: RawCalendarItem[]; hasMore: boolean }> {
  const q = getDb(db);
  const effectiveEnd = sql<string>`coalesce(${outing.endDate}, ${outing.startDate})`;
  const where = and(
    notDeleted(outing),
    lte(outing.startDate, endInclusive),
    gte(effectiveEnd, input.startDate),
    sourceCondition,
  );
  const baseQuery = q
    .select({
      id: outing.id,
      shortcode: outing.shortcode,
      name: outing.name,
      kind: outing.kind,
      startDate: outing.startDate,
      endDate: outing.endDate,
      placeShortcode: place.shortcode,
      placeName: place.name,
    })
    .from(outing)
    .leftJoin(place, and(eq(place.id, outing.placeId), notDeleted(place)))
    .where(where)
    .orderBy(asc(outing.startDate), asc(outing.id));

  const rows = page
    ? await baseQuery.limit(page.limit).offset(page.offset)
    : await baseQuery;
  if (rows.length === 0) return { items: [], hasMore: false };

  const outingIds = rows.map((row) => row.id);
  const [setCounts, attendanceRows] = await Promise.all([
    q
      .select({
        outingId: outingSet.outingId,
        count: sql<number>`count(*)::int`,
      })
      .from(outingSet)
      .where(and(inArray(outingSet.outingId, outingIds), notDeleted(outingSet)))
      .groupBy(outingSet.outingId),
    q
      .select({
        outingId: outingAttendance.outingId,
        partyShortcode: ledgerParty.shortcode,
      })
      .from(outingAttendance)
      .innerJoin(
        ledgerParty,
        and(
          eq(ledgerParty.id, outingAttendance.ledgerPartyId),
          notDeleted(ledgerParty),
        ),
      )
      .where(
        and(
          inArray(outingAttendance.outingId, outingIds),
          notDeleted(outingAttendance),
        ),
      )
      .orderBy(asc(ledgerParty.shortcode)),
  ]);

  const setCountByOuting = new Map(
    setCounts.map((row) => [row.outingId, row.count]),
  );
  const membersByOuting = new Map<string, LedgerPartyShortcode[]>();
  for (const row of attendanceRows) {
    const list = membersByOuting.get(row.outingId) ?? [];
    list.push(parseShortcodeFor("ledgerParty", row.partyShortcode));
    membersByOuting.set(row.outingId, list);
  }

  const items: RawCalendarItem[] = rows.map((row) => ({
    kind: "outing",
    id: parseShortcodeFor("outing", row.shortcode),
    title: row.name,
    outingKind: row.kind,
    placeId: row.placeShortcode
      ? parseShortcodeFor("place", row.placeShortcode)
      : null,
    placeName: row.placeName ?? null,
    setCount: setCountByOuting.get(row.id) ?? 0,
    memberIds: membersByOuting.get(row.id) ?? [],
    startDate: row.startDate,
    endDateExclusive: shiftPlainDate(row.endDate ?? row.startDate, 1),
    interaction: "read-only",
    displayImages: [],
  }));

  return {
    items,
    hasMore: page !== undefined && rows.length === page.limit,
  };
}
