import { TZDate } from "@date-fns/tz";
import {
  addDays,
  addMonths,
  addWeeks,
  differenceInCalendarDays,
  format,
  startOfDay,
  startOfMonth,
  startOfWeek,
} from "date-fns";

import { WEEK_ALIGNED_SPAN } from "~/features/calendar/calendar-period";
import type {
  CalendarEvent,
  CalendarPeriod,
  EventCalendarDateRange,
  EventCalendarOccurrence,
  EventCalendarSegment,
} from "~/features/calendar/event-calendar/event-calendar-types";

type WeekStartsOn = 0 | 1 | 2 | 3 | 4 | 5 | 6;

/** The instant re-expressed in the display time zone (TZDate extends Date). */
function toZoned(date: Date, timeZone: string): TZDate {
  return new TZDate(date.getTime(), timeZone);
}

/** Zoned midnight of the day containing the instant. */
function zonedStartOfDay(date: Date, timeZone: string): TZDate {
  return startOfDay(toZoned(date, timeZone));
}

/** Stable per-day key in the display time zone. */
function getDayKey(date: Date, timeZone: string): string {
  return format(toZoned(date, timeZone), "yyyy-MM-dd");
}

interface ViewRangeOptions {
  timeZone: string;
  weekStartsOn: WeekStartsOn;
}

interface ViewDateRanges {
  visibleRange: EventCalendarDateRange;
  activeRange: EventCalendarDateRange;
}

function getViewDateRange(
  period: CalendarPeriod,
  date: Date,
  opts: ViewRangeOptions,
): ViewDateRanges {
  const { timeZone, weekStartsOn } = opts;
  const zoned = toZoned(date, timeZone);

  const weeks = WEEK_ALIGNED_SPAN.get(period);
  if (weeks) {
    const start = startOfWeek(zoned, { weekStartsOn });
    const end = addWeeks(start, weeks);
    // Active === visible: every day in a week-aligned span belongs to the
    // period, so no cell is `outside`.
    return {
      activeRange: { start, end },
      visibleRange: { start, end },
    };
  }

  // A month draws only the weeks it touches: four to six rows.
  const activeStart = startOfMonth(zoned);
  const activeEnd = startOfMonth(addMonths(zoned, 1));
  return {
    activeRange: { start: activeStart, end: activeEnd },
    visibleRange: {
      start: startOfWeek(activeStart, { weekStartsOn }),
      end: addWeeks(startOfWeek(addDays(activeEnd, -1), { weekStartsOn }), 1),
    },
  };
}

function rangesIntersect(
  a: EventCalendarDateRange,
  b: EventCalendarDateRange,
): boolean {
  return a.start < b.end && a.end > b.start;
}

/**
 * The one canonical multi-day segmentation. Splits an occurrence into per-day
 * segments clamped to the range. Rules (unit-tested in M1): exclusive end - an
 * event ending exactly at zoned midnight emits NO segment for that day;
 * zero-duration events emit one min-height segment; allDay occurrences walk
 * the same absolute instants as timed ones and only drop startMin/endMin, so
 * their bounds have to already BE display-zone midnights (see
 * CalendarEvent.allDay) or the bar paints on the wrong days.
 */
function segmentOccurrence<TData>(
  occurrence: EventCalendarOccurrence<TData>,
  range: EventCalendarDateRange,
  timeZone: string,
): EventCalendarSegment<TData>[] {
  const occStart = occurrence.start;
  const occEnd = occurrence.end;
  const isZeroLength = occEnd.getTime() === occStart.getTime();

  const clampStart = occStart > range.start ? occStart : range.start;
  const clampEnd = occEnd < range.end ? occEnd : range.end;
  if (clampEnd < clampStart) return [];
  if (clampEnd.getTime() === clampStart.getTime() && !isZeroLength) return [];

  const segments: EventCalendarSegment<TData>[] = [];
  let cursor = zonedStartOfDay(clampStart, timeZone);

  // The first pass always runs: a zero-length occurrence emits exactly one
  // segment, and a non-empty one starts at or before clampStart < clampEnd.
  do {
    const next = zonedStartOfDay(
      addDays(toZoned(cursor, timeZone), 1),
      timeZone,
    );
    const segStart = clampStart > cursor ? clampStart : cursor;
    const segEnd = clampEnd < next ? clampEnd : next;

    const emptySeg = segEnd.getTime() <= segStart.getTime();
    if (!emptySeg || isZeroLength) {
      const isStart = segStart.getTime() === occStart.getTime();
      const isEnd = segEnd.getTime() === occEnd.getTime();
      segments.push({
        occurrence,
        day: cursor,
        isStart,
        isEnd,
        continuesBefore: !isStart,
        continuesAfter: !isEnd,
      });
    }
    if (isZeroLength) break;
    cursor = next;
  } while (cursor < clampEnd);

  return segments;
}

/**
 * Build the laned month-row bars for one week: consecutive-day segments of
 * the same occurrence merge into ONE bar (colStart -> colSpan) stacked into
 * lanes. Returns NEW segment objects - the shared per-day segments (also
 * rendered by the all-day rows and day cells) must stay pristine: mutating
 * their isEnd/continues flags gave the first-day chip a whole-bar shape and
 * a bogus end resize handle in the week all-day row, where dragging it
 * collapsed the event to a single day.
 */
function packWeekRowLanes<TData>(
  segments: EventCalendarSegment<TData>[],
  rowIndex: number,
  rowStart: Date,
  timeZone: string,
  columns = 7,
): EventCalendarSegment<TData>[] {
  type Bar = {
    seg: EventCalendarSegment<TData>;
    colStart: number;
    colSpan: number;
    isStart: boolean;
    isEnd: boolean;
    lane: number;
  };

  const bars: Bar[] = segments.map((seg) => {
    const dayIndex = differenceInCalendarDays(
      toZoned(seg.day, timeZone),
      toZoned(rowStart, timeZone),
    );
    return {
      seg,
      colStart: Math.max(0, Math.min(columns - 1, dayIndex)),
      colSpan: 1,
      isStart: seg.isStart,
      isEnd: seg.isEnd,
      lane: 0,
    };
  });

  // Merge consecutive-day segments of the same occurrence into one bar per row
  const merged = new Map<string, Bar>();
  for (const bar of bars) {
    const key = bar.seg.occurrence.key;
    const existing = merged.get(key);
    if (existing) {
      const start = Math.min(existing.colStart, bar.colStart);
      const end = Math.max(
        existing.colStart + existing.colSpan,
        bar.colStart + bar.colSpan,
      );
      existing.colStart = start;
      existing.colSpan = end - start;
      existing.isStart = existing.isStart || bar.isStart;
      existing.isEnd = existing.isEnd || bar.isEnd;
    } else {
      merged.set(key, bar);
    }
  }

  const rowBars = Array.from(merged.values()).sort(
    (a, b) =>
      a.colStart - b.colStart ||
      b.colSpan - a.colSpan ||
      a.seg.occurrence.key.localeCompare(b.seg.occurrence.key),
  );

  const lanes: boolean[][] = [];
  for (const bar of rowBars) {
    let lane = 0;
    for (;;) {
      const row = (lanes[lane] ??= Array.from(
        { length: columns },
        () => false,
      ));
      let free = true;
      for (let c = bar.colStart; c < bar.colStart + bar.colSpan; c++) {
        if (row[c]) {
          free = false;
          break;
        }
      }
      if (free) break;
      lane++;
    }
    for (let c = bar.colStart; c < bar.colStart + bar.colSpan; c++) {
      lanes[lane]![c] = true;
    }
    bar.lane = lane;
  }

  return rowBars.map((bar) => ({
    ...bar.seg,
    isStart: bar.isStart,
    isEnd: bar.isEnd,
    continuesBefore: !bar.isStart,
    continuesAfter: !bar.isEnd,
    lane: bar.lane,
    rowIndex,
    colStart: bar.colStart,
    colSpan: bar.colSpan,
  }));
}

function occurrenceSpansCalendarDays(
  occurrence: EventCalendarOccurrence,
  timeZone: string,
): boolean {
  if (occurrence.end <= occurrence.start) return false;
  const finalCoveredInstant = new Date(occurrence.end.getTime() - 1);
  return (
    differenceInCalendarDays(
      toZoned(finalCoveredInstant, timeZone),
      toZoned(occurrence.start, timeZone),
    ) > 0
  );
}

interface EventCalendarDayBucket<TData = unknown> {
  /** Segments of occurrences crossing calendar days; the week row draws them as bars. */
  spans: EventCalendarSegment<TData>[];
  /** Single-day occurrences, listed in the day's own cell. */
  singles: EventCalendarSegment<TData>[];
}

interface EventCalendarWeekRow<TData = unknown> {
  rowIndex: number;
  rowStart: Date;
  /** Laned bar segments (one per occurrence per row). */
  bars: EventCalendarSegment<TData>[];
}

interface EventCalendarIndex<TData = unknown> {
  occurrences: EventCalendarOccurrence<TData>[];
  byDay: Map<string, EventCalendarDayBucket<TData>>;
  weekRows: EventCalendarWeekRow<TData>[];
}

/** An occurrence covering at least this many days is ongoing. */
const LONG_BAR_DAYS = 5;

/**
 * A row with more ongoing edges than this draws none: the strip already gives
 * each record's dates, and a stack of markers (every yearly Project ending the
 * same day) would cost a lane apiece.
 */
const MAX_ROW_EDGE_MARKERS = 2;

/**
 * Ongoing occurrences are listed once per view rather than drawn in every
 * week row; a row keeps one only where it starts or ends.
 */
function isOngoingOccurrence(
  occurrence: Pick<EventCalendarOccurrence, "start" | "end">,
  timeZone: string,
): boolean {
  return (
    differenceInCalendarDays(
      toZoned(occurrence.end, timeZone),
      toZoned(occurrence.start, timeZone),
    ) >= LONG_BAR_DAYS
  );
}

interface BuildIndexOptions<TData> {
  timeZone: string;
  weekStartsOn: WeekStartsOn;
  eventOrder?: (
    a: EventCalendarOccurrence<TData>,
    b: EventCalendarOccurrence<TData>,
  ) => number;
}

function defaultEventOrder(
  a: EventCalendarOccurrence,
  b: EventCalendarOccurrence,
): number {
  return (
    a.start.getTime() - b.start.getTime() ||
    b.end.getTime() -
      b.start.getTime() -
      (a.end.getTime() - a.start.getTime()) ||
    a.key.localeCompare(b.key)
  );
}

function buildEventIndex<TData>(
  events: CalendarEvent<TData>[],
  visibleRange: EventCalendarDateRange,
  opts: BuildIndexOptions<TData>,
): EventCalendarIndex<TData> {
  const { timeZone, weekStartsOn } = opts;
  const order = opts.eventOrder ?? defaultEventOrder;

  const occurrences: EventCalendarOccurrence<TData>[] = [];
  for (const event of events) {
    const isPoint = event.end.getTime() === event.start.getTime();
    if (
      !rangesIntersect({ start: event.start, end: event.end }, visibleRange) &&
      !(
        isPoint &&
        event.start >= visibleRange.start &&
        event.start < visibleRange.end
      )
    )
      continue;
    occurrences.push({
      key: `${event.id}::${event.start.toISOString()}`,
      eventId: event.id,
      event,
      start: event.start,
      end: event.end,
      allDay: event.allDay ?? false,
    });
  }
  occurrences.sort(order);

  const byDay = new Map<string, EventCalendarDayBucket<TData>>();
  const barSegmentsByRow = new Map<number, EventCalendarSegment<TData>[]>();
  const edgeSegmentsByRow = new Map<number, EventCalendarSegment<TData>[]>();
  const firstRowStart = startOfWeek(toZoned(visibleRange.start, timeZone), {
    weekStartsOn,
  });

  // calendar-day math, not a fixed 168h divisor: DST transition weeks are
  // 167/169h long and the fixed divisor mis-buckets every later Sunday one
  // row early (which then clamps into the wrong column)
  const rowOf = (segment: EventCalendarSegment<TData>) =>
    Math.floor(
      differenceInCalendarDays(toZoned(segment.day, timeZone), firstRowStart) /
        7,
    );
  for (const occurrence of occurrences) {
    const segments = segmentOccurrence(occurrence, visibleRange, timeZone);
    const bar = occurrenceSpansCalendarDays(occurrence, timeZone);
    // An ongoing bar keeps only the rows where it starts or ends.
    const edgeRows =
      bar && isOngoingOccurrence(occurrence, timeZone)
        ? new Set(
            segments
              .filter((segment) => segment.isStart || segment.isEnd)
              .map(rowOf),
          )
        : null;
    for (const seg of segments) {
      const key = getDayKey(seg.day, timeZone);
      let bucket = byDay.get(key);
      if (!bucket) {
        bucket = { spans: [], singles: [] };
        byDay.set(key, bucket);
      }
      if (!bar) {
        bucket.singles.push(seg);
        continue;
      }
      bucket.spans.push(seg);
      const rowIndex = rowOf(seg);
      if (edgeRows && !edgeRows.has(rowIndex)) continue;
      const rows = edgeRows ? edgeSegmentsByRow : barSegmentsByRow;
      const rowBucket = rows.get(rowIndex) ?? [];
      rowBucket.push(seg);
      rows.set(rowIndex, rowBucket);
    }
  }
  for (const [rowIndex, edges] of edgeSegmentsByRow) {
    const records = new Set(edges.map((segment) => segment.occurrence));
    if (records.size > MAX_ROW_EDGE_MARKERS) continue;
    barSegmentsByRow.set(rowIndex, [
      ...(barSegmentsByRow.get(rowIndex) ?? []),
      ...edges,
    ]);
  }

  const weekRows: EventCalendarWeekRow<TData>[] = [];
  for (const [rowIndex, segs] of barSegmentsByRow) {
    const rowStart = addWeeks(firstRowStart, rowIndex);
    weekRows.push({
      rowIndex,
      rowStart,
      bars: packWeekRowLanes(segs, rowIndex, rowStart, timeZone),
    });
  }
  weekRows.sort((a, b) => a.rowIndex - b.rowIndex);

  return { occurrences, byDay, weekRows };
}

/** Week-row geometry in px: the day-number row, one bar lane, one event card. */
const WEEK_ROW = { header: 22, lane: 18, card: 54, empty: 24 } as const;

/**
 * Each week row's height floor. Rows grow past it to fit every event, so the
 * grid scrolls rather than folding; a row with no events of its own shrinks to
 * a date band, and a busy row keeps room for two cards.
 */
function weekRowMinHeights(
  rows: readonly { busiest: number; lanes: number }[],
): number[] {
  return rows.map(({ busiest, lanes }) =>
    busiest === 0 && lanes === 0
      ? WEEK_ROW.empty
      : WEEK_ROW.header +
        lanes * WEEK_ROW.lane +
        (busiest === 0 ? 4 : 2 * WEEK_ROW.card),
  );
}

/** Cache key for index memoization; cheap string compare. */
function getRangeKey(range: EventCalendarDateRange): string {
  return `${range.start.getTime()}-${range.end.getTime()}`;
}

export type { EventCalendarDayBucket, EventCalendarIndex, WeekStartsOn };
export {
  buildEventIndex,
  defaultEventOrder,
  getDayKey,
  getRangeKey,
  getViewDateRange,
  isOngoingOccurrence,
  LONG_BAR_DAYS,
  packWeekRowLanes,
  toZoned,
  WEEK_ROW,
  weekRowMinHeights,
  zonedStartOfDay,
};
