import {
  MAX_PLOT_SPAN_DAYS,
  type PlotBucket,
  type PlotEventsOutput,
  type PlotQueryOutput,
} from "@cubby/schemas/plot";

import { plainDateDaysBetween, shiftPlainDate } from "~/lib/household-date";

import { normalizedEventSpan, type PlotEventRecord } from "./event-bands";

export type EventWellnessReport = "sleep-after-concerts" | "festival-activity";

const WEEKDAY_LABELS = [
  "Sun",
  "Mon",
  "Tue",
  "Wed",
  "Thu",
  "Fri",
  "Sat",
] as const;

/**
 * Gregorian weekday (0 = Sun .. 6 = Sat) for a timezone-free `YYYY-MM-DD`
 * civil date. Uses `Date.UTC` purely as a calendar function — never invents a
 * venue or host timezone.
 */
export function plainDateWeekday(plainDate: string): number {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(plainDate)) {
    throw new RangeError(`Invalid plain date: ${plainDate}`);
  }
  const [year, month, day] = plainDate.split("-").map(Number);
  if (
    year === undefined ||
    month === undefined ||
    day === undefined ||
    !Number.isInteger(year) ||
    !Number.isInteger(month) ||
    !Number.isInteger(day)
  ) {
    throw new RangeError(`Invalid plain date: ${plainDate}`);
  }
  const date = new Date(Date.UTC(year, month - 1, day));
  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day
  ) {
    throw new RangeError(`Invalid plain date: ${plainDate}`);
  }
  return date.getUTCDay();
}

/** Inclusive list of `YYYY-MM-DD` civil dates from `from` through `to`. */
function enumeratePlainDates(from: string, to: string): string[] {
  if (from > to) return [];
  const days = plainDateDaysBetween(from, to);
  const result: string[] = [];
  for (let i = 0; i <= days; i++) {
    result.push(shiftPlainDate(from, i));
  }
  return result;
}

/**
 * Compute the single padded `plot.query` day window needed for a wellness
 * report, clamped to the schema's maximum span so one authorized request
 * covers wake dates and pre/post windows without per-event fetches.
 */
export function wellnessQueryWindow(
  report: EventWellnessReport,
  dateFrom: string,
  dateTo: string,
  includePrecedingOuting = false,
): { dateFrom: string; dateTo: string } {
  const padBefore =
    report === "festival-activity" ? 3 : Number(includePrecedingOuting);
  // +1 day for following wake date on `sleep-after-concerts`;
  // +4 days on `festival-activity` (3 post days + following wake date of post +3).
  const padAfter = report === "festival-activity" ? 4 : 1;

  const baseSpan = plainDateDaysBetween(dateFrom, dateTo);
  const slack = Math.max(0, MAX_PLOT_SPAN_DAYS - baseSpan);
  const appliedAfter = Math.min(padAfter, slack);
  const appliedBefore = Math.min(padBefore, slack - appliedAfter);

  return {
    dateFrom:
      appliedBefore > 0 ? shiftPlainDate(dateFrom, -appliedBefore) : dateFrom,
    dateTo: appliedAfter > 0 ? shiftPlainDate(dateTo, appliedAfter) : dateTo,
  };
}

/** Split long wellness reads below the daily Plot spine cap of 1,826 buckets. */
export function wellnessHealthWindows(
  report: EventWellnessReport,
  dateFrom: string,
  dateTo: string,
): Array<{ dateFrom: string; dateTo: string }> {
  const window = wellnessQueryWindow(report, dateFrom, dateTo);
  const windows: Array<{ dateFrom: string; dateTo: string }> = [];
  for (let from = window.dateFrom; from <= window.dateTo;) {
    const chunkEnd = shiftPlainDate(from, 1799);
    const to = chunkEnd < window.dateTo ? chunkEnd : window.dateTo;
    windows.push({ dateFrom: from, dateTo: to });
    from = shiftPlainDate(to, 1);
  }
  return windows;
}

/**
 * Map a daily `plot.query` series to observed numeric values keyed by civil
 * date (`bucket.start`). Null/missing buckets are omitted, never converted to 0.
 */
function extractDailySeriesMap(
  buckets: readonly PlotBucket[],
  values: ReadonlyArray<number | null> | undefined,
): Map<string, number> {
  const map = new Map<string, number>();
  if (!values) return map;
  const len = Math.min(buckets.length, values.length);
  for (let i = 0; i < len; i++) {
    const value = values[i];
    if (value !== null && value !== undefined && Number.isFinite(value)) {
      map.set(buckets[i]!.start, value);
    }
  }
  return map;
}

export function extractDailyMetricMap(
  query: PlotQueryOutput | undefined,
  metric: "health.sleep_duration" | "health.steps" | "health.active_energy",
): Map<string, number> {
  if (!query) return new Map();
  const series = query.series.find((s) => s.metric === metric);
  return extractDailySeriesMap(query.buckets, series?.values);
}

function mean(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  let sum = 0;
  for (const v of values) sum += v;
  return sum / values.length;
}

export function wellnessReportEvents(
  events: readonly PlotEventRecord[],
  report: EventWellnessReport,
  dateFrom: string,
  dateTo: string,
): PlotEventRecord[] {
  const kind = report === "sleep-after-concerts" ? "concert" : "festival";
  return events.filter((event) => {
    if (event.kind !== kind) return false;
    const { start, end } = normalizedEventSpan(event);
    if (
      report === "sleep-after-concerts" &&
      event.attendedSetDates.length > 0
    ) {
      return event.attendedSetDates.some(
        (day) => day >= dateFrom && day <= dateTo,
      );
    }
    return start <= dateTo && end >= dateFrom;
  });
}

function uniqueSortedDates(dates: readonly string[]): string[] {
  return [...new Set(dates)].sort((a, b) => a.localeCompare(b));
}

// ── Sleep after concerts ─────────────────────────────────────────────────────

interface ConcertSleepNight {
  showDate: string;
  wakeDate: string;
  events: PlotEventRecord[];
  sleepHours: number | null;
  baselineHours: number | null;
  baselineCount: number;
  deltaHours: number | null;
  hasAdjacentEvent: boolean;
  adjacentEventNames: string[];
}

interface ConcertWeekdayComparison {
  wakeWeekday: number;
  wakeWeekdayLabel: string;
  showWeekdayLabel: string;
  concertNights: number;
  concertMeanHours: number | null;
  baselineNights: number;
  baselineMeanHours: number | null;
  deltaHours: number | null;
}

export interface SleepAfterConcertsAnalysis {
  dateFrom: string;
  dateTo: string;
  candidateNights: number;
  observedNights: number;
  missingSleepNights: number;
  adjacentEventNights: number;
  unmatchedWeekdayNights: number;
  unconfirmedMultiDayConcerts: PlotEventRecord[];
  concertMeanHours: number | null;
  pairedConcertMeanHours: number | null;
  /** Weighted by the weekday mix of observed concert nights that have a non-event baseline. */
  matchedBaselineHours: number | null;
  deltaHours: number | null;
  baselineNightsTotal: number;
  coverageRatio: number | null;
  nights: ConcertSleepNight[];
  byWeekday: ConcertWeekdayComparison[];
}

/**
 * Align each attendee concert show date `D` to the following wake date `D + 1`
 * and compare against matched non-event weekdays in `[dateFrom, dateTo + 1]`.
 *
 * - Never assumes per-day attendance for multi-day concerts lacking
 *   `attendedSetDates`.
 * - Excludes nights following any attended outing from the non-event baseline.
 * - Flags adjacent or same-day outings without silently dropping them.
 */
export function analyzeSleepAfterConcerts(input: {
  events: PlotEventsOutput["events"];
  sleepByWakeDate: ReadonlyMap<string, number>;
  dateFrom: string;
  dateTo: string;
}): SleepAfterConcertsAnalysis {
  const { events, sleepByWakeDate, dateFrom, dateTo } = input;
  const concerts = wellnessReportEvents(
    events,
    "sleep-after-concerts",
    dateFrom,
    dateTo,
  );
  const unconfirmedMultiDayConcerts: PlotEventRecord[] = [];

  // Map showDate -> concerts confirmed on that show date.
  const concertsByShowDate = new Map<string, PlotEventRecord[]>();
  for (const concert of concerts) {
    const { start, end } = normalizedEventSpan(concert);
    let confirmedDates: string[];
    if (concert.attendedSetDates.length > 0) {
      confirmedDates = uniqueSortedDates(concert.attendedSetDates).filter(
        (d) => d >= dateFrom && d <= dateTo,
      );
    } else if (start === end) {
      confirmedDates = start >= dateFrom && start <= dateTo ? [start] : [];
    } else {
      unconfirmedMultiDayConcerts.push(concert);
      confirmedDates = [];
    }

    for (const showDate of confirmedDates) {
      const list = concertsByShowDate.get(showDate) ?? [];
      list.push(concert);
      concertsByShowDate.set(showDate, list);
    }
  }

  // Track every civil day touched by any outing so non-event baseline nights
  // are never contaminated by festivals, concerts, or other outings.
  const anyOutingDates = new Set<string>();
  const normalizedOutings = events.map((event) => ({
    event,
    ...normalizedEventSpan(event),
  }));
  // Include one day before `dateFrom` if an outing overlaps it, because its
  // following wake date is `dateFrom`.
  const dayBeforeWindow = shiftPlainDate(dateFrom, -1);
  for (const { start, end } of normalizedOutings) {
    const clippedStart = start < dateFrom ? dateFrom : start;
    const clippedEnd = end > dateTo ? dateTo : end;
    for (const d of enumeratePlainDates(clippedStart, clippedEnd)) {
      anyOutingDates.add(d);
    }
    if (start <= dayBeforeWindow && end >= dayBeforeWindow) {
      anyOutingDates.add(dayBeforeWindow);
    }
  }

  const concertWakeDates = new Set<string>();
  for (const showDate of concertsByShowDate.keys()) {
    concertWakeDates.add(shiftPlainDate(showDate, 1));
  }

  // Build non-event baseline sleep grouped by wake weekday across the window.
  const baselineWakeEnd = shiftPlainDate(dateTo, 1);
  const baselineByWeekday = new Map<number, number[]>();
  for (let w = 0; w < 7; w++) baselineByWeekday.set(w, []);

  for (const wakeDate of enumeratePlainDates(dateFrom, baselineWakeEnd)) {
    if (concertWakeDates.has(wakeDate)) continue;
    const precedingDay = shiftPlainDate(wakeDate, -1);
    if (anyOutingDates.has(precedingDay)) continue;
    const sleep = sleepByWakeDate.get(wakeDate);
    if (sleep === undefined) continue;
    baselineByWeekday.get(plainDateWeekday(wakeDate))!.push(sleep);
  }

  const sortedShowDates = [...concertsByShowDate.keys()].sort((a, b) =>
    a.localeCompare(b),
  );

  const nights: ConcertSleepNight[] = [];
  const concertSleepByWeekday = new Map<number, number[]>();

  let observedNights = 0;
  let missingSleepNights = 0;
  let adjacentEventNights = 0;
  let unmatchedWeekdayNights = 0;

  const observedConcertSleeps: number[] = [];
  const pairedConcertSleeps: number[] = [];
  const pairedBaselineSleeps: number[] = [];

  for (const showDate of sortedShowDates) {
    const dayConcerts = concertsByShowDate.get(showDate)!;
    const wakeDate = shiftPlainDate(showDate, 1);
    const wakeWeekday = plainDateWeekday(wakeDate);

    const prevDay = shiftPlainDate(showDate, -1);
    const nextDay = wakeDate;
    const selfIds = new Set(dayConcerts.map((c) => c.outingId));
    const adjacentNames: string[] = [];

    // Multiple concerts on the same show date share the same wake night.
    if (dayConcerts.length > 1) {
      adjacentNames.push("Multiple concerts same day");
    }
    for (const { event, start, end } of normalizedOutings) {
      const overlapsAdjacent = start <= nextDay && end >= prevDay;
      if (!overlapsAdjacent) continue;
      if (selfIds.has(event.outingId)) {
        // Multi-day concert with another confirmed show date on prevDay or nextDay.
        if (
          event.attendedSetDates.includes(prevDay) ||
          event.attendedSetDates.includes(nextDay)
        ) {
          if (!adjacentNames.includes(event.name)) {
            adjacentNames.push(event.name);
          }
        }
        continue;
      }
      if (!adjacentNames.includes(event.name)) {
        adjacentNames.push(event.name);
      }
    }

    const hasAdjacentEvent = adjacentNames.length > 0;
    if (hasAdjacentEvent) adjacentEventNights += 1;

    const sleepHours = sleepByWakeDate.get(wakeDate) ?? null;
    const weekdayBaseline = baselineByWeekday.get(wakeWeekday)!;
    const baselineHours = mean(weekdayBaseline);
    const baselineCount = weekdayBaseline.length;
    const deltaHours =
      sleepHours !== null && baselineHours !== null
        ? sleepHours - baselineHours
        : null;

    if (sleepHours !== null) {
      observedNights += 1;
      observedConcertSleeps.push(sleepHours);
      const list = concertSleepByWeekday.get(wakeWeekday) ?? [];
      list.push(sleepHours);
      concertSleepByWeekday.set(wakeWeekday, list);

      if (baselineHours !== null) {
        pairedConcertSleeps.push(sleepHours);
        pairedBaselineSleeps.push(baselineHours);
      } else {
        unmatchedWeekdayNights += 1;
      }
    } else {
      missingSleepNights += 1;
    }

    nights.push({
      showDate,
      wakeDate,
      events: dayConcerts,
      sleepHours,
      baselineHours,
      baselineCount,
      deltaHours,
      hasAdjacentEvent,
      adjacentEventNames: adjacentNames,
    });
  }

  const byWeekday: ConcertWeekdayComparison[] = [
    ...concertSleepByWeekday.keys(),
  ]
    .sort((a, b) => a - b)
    .map((wakeWeekday) => {
      const showWeekday = (wakeWeekday + 6) % 7;
      const concertVals = concertSleepByWeekday.get(wakeWeekday) ?? [];
      const baseVals = baselineByWeekday.get(wakeWeekday)!;
      const concertMean = mean(concertVals);
      const baseMean = mean(baseVals);
      return {
        wakeWeekday,
        wakeWeekdayLabel: WEEKDAY_LABELS[wakeWeekday]!,
        showWeekdayLabel: WEEKDAY_LABELS[showWeekday]!,
        concertNights: concertVals.length,
        concertMeanHours: concertMean,
        baselineNights: baseVals.length,
        baselineMeanHours: baseMean,
        deltaHours:
          concertMean !== null && baseMean !== null
            ? concertMean - baseMean
            : null,
      };
    });

  let baselineNightsTotal = 0;
  for (const w of concertSleepByWeekday.keys()) {
    baselineNightsTotal += baselineByWeekday.get(w)!.length;
  }

  const concertMeanHours = mean(observedConcertSleeps);
  const matchedBaselineHours = mean(pairedBaselineSleeps);
  const pairedConcertMean = mean(pairedConcertSleeps);
  const deltaHours =
    pairedConcertMean !== null && matchedBaselineHours !== null
      ? pairedConcertMean - matchedBaselineHours
      : null;

  const candidateNights = sortedShowDates.length;
  return {
    dateFrom,
    dateTo,
    candidateNights,
    observedNights,
    missingSleepNights,
    adjacentEventNights,
    unmatchedWeekdayNights,
    unconfirmedMultiDayConcerts,
    concertMeanHours,
    pairedConcertMeanHours: pairedConcertMean,
    matchedBaselineHours,
    deltaHours,
    baselineNightsTotal,
    coverageRatio:
      candidateNights > 0 ? observedNights / candidateNights : null,
    nights,
    byWeekday,
  };
}

// ── Festival activity ────────────────────────────────────────────────────────

export interface FestivalPhaseMetrics {
  expectedDays: number;
  excludedOverlapDays: number;
  stepsAvg: number | null;
  stepsCount: number;
  activeEnergyAvg: number | null;
  activeEnergyCount: number;
  /** Sleep aligned to the following wake date (`D + 1`) for each day `D`. */
  sleepAvg: number | null;
  sleepCount: number;
}

type FestivalAttendanceStatus = "full" | "partial" | "unknown";
type FestivalCoverageStatus = "complete" | "partial" | "missing";

interface FestivalActivityRow {
  event: PlotEventRecord;
  start: string;
  end: string;
  calendarDayCount: number;
  confirmedDays: string[];
  unconfirmedDays: string[];
  attendanceStatus: FestivalAttendanceStatus;
  coverageStatus: FestivalCoverageStatus;
  pre: FestivalPhaseMetrics;
  during: FestivalPhaseMetrics;
  post: FestivalPhaseMetrics;
}

interface AlignedFestivalSlot {
  key: string;
  phase: "pre" | "during" | "post";
  /** Relative offset: -3..-1 for pre, 1..N for festival day, +1..+3 for post. */
  offset: number;
  label: string;
  eligibleFestivals: number;
  stepsAvg: number | null;
  stepsCount: number;
  activeEnergyAvg: number | null;
  activeEnergyCount: number;
  sleepAvg: number | null;
  sleepCount: number;
}

export interface FestivalActivityAnalysis {
  dateFrom: string;
  dateTo: string;
  totalFestivals: number;
  includedFestivals: number;
  partialAttendanceFestivals: number;
  unknownAttendanceFestivals: number;
  pre: FestivalPhaseMetrics;
  during: FestivalPhaseMetrics;
  post: FestivalPhaseMetrics;
  deltasVsPre: {
    duringSteps: number | null;
    duringActiveEnergy: number | null;
    duringSleep: number | null;
  };
  alignedSlots: AlignedFestivalSlot[];
  festivals: FestivalActivityRow[];
}

function recordDayObservations(
  day: string,
  target: { steps: number[]; energy: number[]; sleep: number[] },
  stepsByDay: ReadonlyMap<string, number>,
  energyByDay: ReadonlyMap<string, number>,
  sleepByWakeDate: ReadonlyMap<string, number>,
): void {
  const s = stepsByDay.get(day);
  if (s !== undefined) target.steps.push(s);
  const e = energyByDay.get(day);
  if (e !== undefined) target.energy.push(e);
  const sl = sleepByWakeDate.get(shiftPlainDate(day, 1));
  if (sl !== undefined) target.sleep.push(sl);
}

function summarizePhase(
  days: readonly string[],
  excludedOverlapDays: number,
  stepsByDay: ReadonlyMap<string, number>,
  energyByDay: ReadonlyMap<string, number>,
  sleepByWakeDate: ReadonlyMap<string, number>,
): FestivalPhaseMetrics {
  const obs = {
    steps: [] as number[],
    energy: [] as number[],
    sleep: [] as number[],
  };
  for (const day of days) {
    recordDayObservations(day, obs, stepsByDay, energyByDay, sleepByWakeDate);
  }

  return {
    expectedDays: days.length,
    excludedOverlapDays,
    stepsAvg: mean(obs.steps),
    stepsCount: obs.steps.length,
    activeEnergyAvg: mean(obs.energy),
    activeEnergyCount: obs.energy.length,
    sleepAvg: mean(obs.sleep),
    sleepCount: obs.sleep.length,
  };
}

/**
 * Analyze steps, active energy, and following-wake-date sleep across local
 * festival days with aligned 3-day pre/post windows.
 *
 * - Uses per-member confirmed set dates (`attendedSetDates`) for multi-day
 *   festivals; never assumes attendance on unconfirmed festival days.
 * - Excludes pre/post days overlapped by another outing.
 * - Preserves partial coverage instead of substituting zeros.
 */
export function analyzeFestivalActivity(input: {
  events: PlotEventsOutput["events"];
  stepsByDay: ReadonlyMap<string, number>;
  activeEnergyByDay: ReadonlyMap<string, number>;
  sleepByWakeDate: ReadonlyMap<string, number>;
  dateFrom: string;
  dateTo: string;
}): FestivalActivityAnalysis {
  const {
    events,
    stepsByDay,
    activeEnergyByDay,
    sleepByWakeDate,
    dateFrom,
    dateTo,
  } = input;

  const festivals = wellnessReportEvents(
    events,
    "festival-activity",
    dateFrom,
    dateTo,
  );
  const allOutingSpans = events.map((event) => ({
    outingId: event.outingId,
    ...normalizedEventSpan(event),
  }));

  const isOverlappedByOtherOuting = (day: string, selfId: string): boolean =>
    allOutingSpans.some(
      (o) => o.outingId !== selfId && o.start <= day && day <= o.end,
    );

  const rows: FestivalActivityRow[] = [];
  const allPreDays: string[] = [];
  const allDuringDays: string[] = [];
  const allPostDays: string[] = [];
  let totalPreOverlapExcluded = 0;
  let totalPostOverlapExcluded = 0;
  let includedFestivals = 0;
  let partialAttendanceFestivals = 0;
  let unknownAttendanceFestivals = 0;

  // Aligned slot accumulators keyed by slot key (`pre:-3`, `during:1`, `post:1`).
  interface SlotAccum {
    key: string;
    phase: "pre" | "during" | "post";
    offset: number;
    label: string;
    eligibleFestivals: number;
    steps: number[];
    energy: number[];
    sleep: number[];
  }
  const slotMap = new Map<string, SlotAccum>();
  const touchSlot = (
    phase: "pre" | "during" | "post",
    offset: number,
  ): SlotAccum => {
    const key = `${phase}:${offset}`;
    let slot = slotMap.get(key);
    if (!slot) {
      const label =
        phase === "pre"
          ? `Pre ${offset}`
          : phase === "during"
            ? `Day ${offset}`
            : `Post +${offset}`;
      slot = {
        key,
        phase,
        offset,
        label,
        eligibleFestivals: 0,
        steps: [],
        energy: [],
        sleep: [],
      };
      slotMap.set(key, slot);
    }
    return slot;
  };

  const makeEmptyPhase = () =>
    summarizePhase([], 0, stepsByDay, activeEnergyByDay, sleepByWakeDate);

  for (const festival of festivals) {
    const { start, end } = normalizedEventSpan(festival);
    const calendarDays = enumeratePlainDates(start, end);
    const calendarDayCount = calendarDays.length;

    let confirmedDays: string[];
    let unconfirmedDays: string[];
    let attendanceStatus: FestivalAttendanceStatus;

    if (festival.attendedSetDates.length > 0) {
      confirmedDays = uniqueSortedDates(festival.attendedSetDates);
      const confirmedSet = new Set(confirmedDays);
      unconfirmedDays = calendarDays.filter((d) => !confirmedSet.has(d));
      attendanceStatus = unconfirmedDays.length > 0 ? "partial" : "full";
    } else if (calendarDayCount === 1) {
      confirmedDays = calendarDays;
      unconfirmedDays = [];
      attendanceStatus = "full";
    } else {
      confirmedDays = [];
      unconfirmedDays = calendarDays;
      attendanceStatus = "unknown";
    }

    if (attendanceStatus === "unknown") {
      unknownAttendanceFestivals += 1;
      rows.push({
        event: festival,
        start,
        end,
        calendarDayCount,
        confirmedDays,
        unconfirmedDays,
        attendanceStatus,
        coverageStatus: "missing",
        pre: makeEmptyPhase(),
        during: makeEmptyPhase(),
        post: makeEmptyPhase(),
      });
      continue;
    }

    includedFestivals += 1;
    if (attendanceStatus === "partial") partialAttendanceFestivals += 1;

    const preDays: string[] = [];
    let preOverlap = 0;
    for (const offset of [-3, -2, -1] as const) {
      const day = shiftPlainDate(start, offset);
      if (isOverlappedByOtherOuting(day, festival.outingId)) {
        preOverlap += 1;
        continue;
      }
      preDays.push(day);
      const slot = touchSlot("pre", offset);
      slot.eligibleFestivals += 1;
      recordDayObservations(
        day,
        slot,
        stepsByDay,
        activeEnergyByDay,
        sleepByWakeDate,
      );
    }

    for (const day of confirmedDays) {
      const dayNumber = Math.max(1, plainDateDaysBetween(start, day) + 1);
      const slot = touchSlot("during", dayNumber);
      slot.eligibleFestivals += 1;
      recordDayObservations(
        day,
        slot,
        stepsByDay,
        activeEnergyByDay,
        sleepByWakeDate,
      );
    }

    const postDays: string[] = [];
    let postOverlap = 0;
    for (const offset of [1, 2, 3] as const) {
      const day = shiftPlainDate(end, offset);
      if (isOverlappedByOtherOuting(day, festival.outingId)) {
        postOverlap += 1;
        continue;
      }
      postDays.push(day);
      const slot = touchSlot("post", offset);
      slot.eligibleFestivals += 1;
      recordDayObservations(
        day,
        slot,
        stepsByDay,
        activeEnergyByDay,
        sleepByWakeDate,
      );
    }

    allPreDays.push(...preDays);
    allDuringDays.push(...confirmedDays);
    allPostDays.push(...postDays);
    totalPreOverlapExcluded += preOverlap;
    totalPostOverlapExcluded += postOverlap;

    const pre = summarizePhase(
      preDays,
      preOverlap,
      stepsByDay,
      activeEnergyByDay,
      sleepByWakeDate,
    );
    const during = summarizePhase(
      confirmedDays,
      0,
      stepsByDay,
      activeEnergyByDay,
      sleepByWakeDate,
    );
    const post = summarizePhase(
      postDays,
      postOverlap,
      stepsByDay,
      activeEnergyByDay,
      sleepByWakeDate,
    );

    const anyObserved =
      during.stepsCount > 0 ||
      during.activeEnergyCount > 0 ||
      during.sleepCount > 0;
    const allComplete =
      attendanceStatus === "full" &&
      during.stepsCount === during.expectedDays &&
      during.activeEnergyCount === during.expectedDays &&
      during.sleepCount === during.expectedDays;

    rows.push({
      event: festival,
      start,
      end,
      calendarDayCount,
      confirmedDays,
      unconfirmedDays,
      attendanceStatus,
      coverageStatus: !anyObserved
        ? "missing"
        : allComplete
          ? "complete"
          : "partial",
      pre,
      during,
      post,
    });
  }

  const phaseOrder = { pre: 0, during: 1, post: 2 } as const;
  const alignedSlots: AlignedFestivalSlot[] = [...slotMap.values()]
    .sort(
      (a, b) =>
        phaseOrder[a.phase] - phaseOrder[b.phase] || a.offset - b.offset,
    )
    .map((slot) => ({
      key: slot.key,
      phase: slot.phase,
      offset: slot.offset,
      label: slot.label,
      eligibleFestivals: slot.eligibleFestivals,
      stepsAvg: mean(slot.steps),
      stepsCount: slot.steps.length,
      activeEnergyAvg: mean(slot.energy),
      activeEnergyCount: slot.energy.length,
      sleepAvg: mean(slot.sleep),
      sleepCount: slot.sleep.length,
    }));

  const pre = summarizePhase(
    allPreDays,
    totalPreOverlapExcluded,
    stepsByDay,
    activeEnergyByDay,
    sleepByWakeDate,
  );
  const during = summarizePhase(
    allDuringDays,
    0,
    stepsByDay,
    activeEnergyByDay,
    sleepByWakeDate,
  );
  const post = summarizePhase(
    allPostDays,
    totalPostOverlapExcluded,
    stepsByDay,
    activeEnergyByDay,
    sleepByWakeDate,
  );

  const diff = (a: number | null, b: number | null) =>
    a !== null && b !== null ? a - b : null;

  return {
    dateFrom,
    dateTo,
    totalFestivals: festivals.length,
    includedFestivals,
    partialAttendanceFestivals,
    unknownAttendanceFestivals,
    pre,
    during,
    post,
    deltasVsPre: {
      duringSteps: diff(during.stepsAvg, pre.stepsAvg),
      duringActiveEnergy: diff(during.activeEnergyAvg, pre.activeEnergyAvg),
      duringSleep: diff(during.sleepAvg, pre.sleepAvg),
    },
    alignedSlots,
    festivals: rows,
  };
}
