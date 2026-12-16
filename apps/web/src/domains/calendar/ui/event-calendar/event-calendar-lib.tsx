import {
  epochDayOf,
  plainDateOfEpochDay,
} from "@cubby/schemas/values/calendar-layout/days";
import {
  type LayoutSpan,
  placeWeeks,
  segment,
  type SpanRun,
  stackRow,
} from "@cubby/schemas/values/calendar-layout/layout";
import { TZDate } from "@date-fns/tz";
import {
  addDays,
  addMonths,
  addWeeks,
  differenceInCalendarDays,
  startOfDay,
  startOfMonth,
  startOfWeek,
} from "date-fns";

import { WEEK_ALIGNED_SPAN } from "~/domains/calendar/ui/calendar-period";
import type {
  CalendarEvent,
  CalendarPeriod,
  EventCalendarDateRange,
  EventCalendarOccurrence,
  EventCalendarSegment,
} from "~/domains/calendar/ui/event-calendar/event-calendar-types";
import { formatPlainDate } from "~/lib/plain-date";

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
  return formatPlainDate(toZoned(date, timeZone));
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
    // Week trails the next week, drawn compact below it; the period (and its
    // totals) stays the one week. Otherwise every drawn day is the period's.
    return {
      activeRange: { start, end },
      visibleRange: {
        start,
        end: period === "week" ? addWeeks(start, 1 + weeks) : end,
      },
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
  spans: EventCalendarSegment<TData>[];
  /** Laned bar segments (one per occurrence per row), only those given a lane. */
  bars: EventCalendarSegment<TData>[];
  /** Lanes the bars use, at most `SPAN_LANE_CAP`. */
  lanes: number;
  /** Spans in this row that found no lane under the cap. */
  hiddenSpans: number;
}

/**
 * Span bars a week row stacks before its day records. Spans past the cap drop
 * out of the bars and are counted for the week gutter's "+N ongoing"; the day
 * card still lists every one. Apple keeps the same cap.
 */
const SPAN_LANE_CAP = 3;

/** A bar's label reads across at least this many columns when its lane is free. */
const LABEL_SPILL_COLUMNS = 2;

interface EventCalendarIndex<TData = unknown> {
  occurrences: EventCalendarOccurrence<TData>[];
  byDay: Map<string, EventCalendarDayBucket<TData>>;
  weekRows: EventCalendarWeekRow<TData>[];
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
  const firstRowStart = startOfWeek(toZoned(visibleRange.start, timeZone), {
    weekStartsOn,
  });
  // The shared layout engine works on day integers; the grid's zoned
  // midnights convert through their day keys, so DST weeks stay seven days.
  const epochDay = (date: Date) => epochDayOf(getDayKey(date, timeZone));
  const placement = placeWeeks(
    { start: epochDay(visibleRange.start), end: epochDay(visibleRange.end) },
    1,
  );
  const spans: LayoutSpan[] = [];
  const barOccurrences = new Map<string, EventCalendarOccurrence<TData>>();
  const segmentDays = new Map<string, Date>();
  for (const occurrence of occurrences) {
    const segments = segmentOccurrence(occurrence, visibleRange, timeZone);
    const bar = occurrenceSpansCalendarDays(occurrence, timeZone);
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
      segmentDays.set(`${occurrence.key}@${key}`, seg.day);
    }
    if (!bar) continue;
    barOccurrences.set(occurrence.key, occurrence);
    spans.push({
      id: occurrence.key,
      start: epochDay(occurrence.start),
      end: epochDay(new Date(occurrence.end.getTime() - 1)) + 1,
    });
  }

  const runsByRow = new Map<number, SpanRun[]>();
  for (const run of segment(spans, placement)) {
    const row = runsByRow.get(run.row) ?? [];
    row.push(run);
    runsByRow.set(run.row, row);
  }
  const weekRows: EventCalendarWeekRow<TData>[] = [];
  for (const [rowIndex, runs] of runsByRow) {
    const rowStart = addWeeks(firstRowStart, rowIndex);
    const spans = runs.flatMap((run) => {
      const occurrence = barOccurrences.get(run.id);
      if (!occurrence) return [];
      return [
        {
          occurrence,
          day:
            segmentDays.get(
              `${occurrence.key}@${plainDateOfEpochDay(run.firstDay)}`,
            ) ?? rowStart,
          isStart: !run.clippedStart,
          isEnd: !run.clippedEnd,
          continuesBefore: run.clippedStart,
          continuesAfter: run.clippedEnd,
          rowIndex,
          colStart: run.from,
          colSpan: run.to - run.from,
        },
      ];
    });
    const layout = packWeekBars(spans, placement.cols, SPAN_LANE_CAP);
    weekRows.push({
      rowIndex,
      rowStart,
      spans,
      bars: layout.bars,
      lanes: layout.lanes,
      hiddenSpans: spans.length - layout.bars.length,
    });
  }
  weekRows.sort((a, b) => a.rowIndex - b.rowIndex);

  return { occurrences, byDay, weekRows };
}

function packWeekBars<TData>(
  spans: EventCalendarSegment<TData>[],
  columns: number,
  cap: number,
) {
  const stacked = stackRow(
    spans.map((span) => {
      const from = span.colStart ?? 0;
      return {
        id: span.occurrence.key,
        from,
        to: from + (span.colSpan ?? 1),
        priority: span.occurrence.event.priority ?? 0,
      };
    }),
    [],
    columns,
    cap,
  );
  const taken = Array.from({ length: stacked.used }, () =>
    Array.from({ length: columns }, () => false),
  );
  for (const run of stacked.runs) {
    if (run.lane < 0) continue;
    for (let col = run.from; col < run.to; col += 1)
      taken[run.lane]![col] = true;
  }
  const bars = stacked.runs.flatMap((placed, index) => {
    if (placed.lane < 0) return [];
    let labelTo = placed.to;
    while (
      labelTo < columns &&
      labelTo - placed.from < LABEL_SPILL_COLUMNS &&
      !taken[placed.lane]![labelTo]
    )
      labelTo += 1;
    return [
      {
        ...spans[index]!,
        lane: placed.lane,
        labelSpan: labelTo - placed.from,
      },
    ];
  });
  return { bars, lanes: stacked.used };
}

function compactWeekBars(spans: EventCalendarSegment[], columns: number) {
  const unique = [
    ...new Map(spans.map((span) => [span.occurrence.key, span])).values(),
  ];
  const packed = packWeekBars(
    unique.filter((span) => span.isStart || span.isEnd),
    columns,
    1,
  );
  const shown = new Set(packed.bars.map((bar) => bar.occurrence.key));
  return {
    ...packed,
    spans: unique,
    hidden: unique.filter((span) => !shown.has(span.occurrence.key)),
  };
}

interface AdaptiveWeekDemand {
  days: { records: number; extras: number }[];
  rail: number;
  spanLines: number;
  disclosure: boolean;
  /** Additional line for boundary bars when a disclosure line is needed too. */
  boundaryLine: boolean;
}

/** Keep the first title and day controls, then spend spare height on more titles and bars. */
function fitAdaptiveWeeks(rows: AdaptiveWeekDemand[], height: number) {
  const layout = rows.map(({ days, rail, spanLines, disclosure }) => {
    const floor =
      WEEK_ROW.header + WEEK_ROW.pad + 1 + spanLines * WEEK_ROW.line;
    const peak = (lines: number) =>
      Math.max(
        0,
        ...days.map(({ records, extras }) => Math.min(records, lines) + extras),
      );
    const heightAt = (lines: number, boundary: boolean) =>
      Math.max(
        rail + 1,
        floor + (peak(lines) + Number(boundary)) * WEEK_ROW.line,
      ) + (disclosure ? WEEK_ROW.line + 1 : 0);
    return {
      heightAt,
      lines: 1,
      showBoundary: false,
      busiest: Math.max(0, ...days.map((day) => day.records)),
    };
  });
  let room =
    height - layout.reduce((sum, row) => sum + row.heightAt(1, false), 0);
  const fitTitles = (lines: number) => {
    for (const row of layout) {
      if (row.lines !== lines - 1 || lines > row.busiest) continue;
      const cost =
        row.heightAt(lines, row.showBoundary) -
        row.heightAt(row.lines, row.showBoundary);
      if (cost > Math.max(0, room)) continue;
      row.lines = lines;
      room -= cost;
    }
  };
  fitTitles(2);
  for (const [index, row] of layout.entries()) {
    if (!rows[index]?.boundaryLine) continue;
    const cost = row.heightAt(row.lines, true) - row.heightAt(row.lines, false);
    if (cost > Math.max(0, room)) continue;
    row.showBoundary = true;
    room -= cost;
  }
  const mostTitles = Math.max(0, ...layout.map((row) => row.busiest));
  for (let lines = 3; lines <= mostTitles; lines += 1) {
    fitTitles(lines);
    if (layout.every((row) => row.lines < lines)) break;
  }
  return layout.map(({ lines, showBoundary }) => ({ lines, showBoundary }));
}

/**
 * Week-row geometry in px: the day-number row, and one line, the pitch both a
 * span's lane and a one-line record take. A two-line record is `brief` tall.
 */
const WEEK_ROW = { header: 24, line: 20, card: 52, pad: 4 } as const;

/**
 * Each week row's height floor when rows grow to fit (Week, 2 weeks): a row
 * keeps room for its lanes and at least two records.
 */
function weekRowMinHeights(
  rows: readonly { busiest: number; lanes: number; recordPx: number }[],
): number[] {
  return rows.map(
    ({ busiest, lanes, recordPx }) =>
      WEEK_ROW.header +
      WEEK_ROW.pad +
      lanes * WEEK_ROW.line +
      Math.max(2, busiest) * recordPx,
  );
}

/** Cache key for index memoization; cheap string compare. */
function getRangeKey(range: EventCalendarDateRange): string {
  return `${range.start.getTime()}-${range.end.getTime()}`;
}

export type { EventCalendarDayBucket, EventCalendarIndex, WeekStartsOn };
export {
  buildEventIndex,
  compactWeekBars,
  defaultEventOrder,
  fitAdaptiveWeeks,
  getDayKey,
  getRangeKey,
  getViewDateRange,
  toZoned,
  WEEK_ROW,
  weekRowMinHeights,
  zonedStartOfDay,
};
