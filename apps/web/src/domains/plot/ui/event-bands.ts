import type { PlotBucket, PlotEventsOutput } from "@cubby/schemas/plot";

import { plainDateDaysBetween } from "~/lib/household-date";

export type PlotEventRecord = PlotEventsOutput["events"][number];

export interface PositionedEventBand {
  event: PlotEventRecord;
  /** Normalized inclusive civil date start/end (never inverted). */
  start: string;
  end: string;
  /** Inclusive bucket index span overlapping this event. */
  startIndex: number;
  endIndex: number;
  /** Percentage geometry on the shared bucket strip (0–100). */
  leftPct: number;
  widthPct: number;
  rightPct: number;
  /** Calendar day count of the outing itself (1 = single-day). */
  spanDays: number;
  isMultiDay: boolean;
  /** True when the outing begins before the first visible bucket or ends after the last. */
  clippedStart: boolean;
  clippedEnd: boolean;
}

export interface EventBandCluster {
  id: string;
  events: PositionedEventBand[];
  startIndex: number;
  endIndex: number;
  leftPct: number;
  widthPct: number;
  rightPct: number;
  start: string;
  end: string;
  bucketLabel: string;
  isCluster: boolean;
  isMultiDay: boolean;
}

export interface EventBandsLayout {
  clusters: EventBandCluster[];
  visibleEvents: PositionedEventBand[];
  outOfRangeCount: number;
}

export interface EventBandLayoutOptions {
  /**
   * Minimum horizontal gap (in strip percentage points) between adjacent
   * bands before they merge into one interactive cluster. Keeps dense
   * timelines readable without losing individual records.
   */
  minGapPct?: number;
}

const DEFAULT_MIN_GAP_PCT = 1.5;

function bucketSpanLabel(
  buckets: readonly PlotBucket[],
  startIndex: number,
  endIndex: number,
): string {
  const first = buckets[startIndex];
  const last = buckets[endIndex];
  if (!first) return "";
  if (!last || startIndex === endIndex) return first.label;
  return `${first.label} – ${last.label}`;
}

/**
 * Project dated outings onto the chart's shared bucket spine and cluster
 * overlapping or crowded bands. Events stay on their own calendar strip and
 * never enter metric calculations.
 */
export function buildEventBandsLayout(
  events: readonly PlotEventRecord[],
  buckets: readonly PlotBucket[],
  options: EventBandLayoutOptions = {},
): EventBandsLayout {
  if (buckets.length === 0 || events.length === 0) {
    return {
      clusters: [],
      visibleEvents: [],
      outOfRangeCount: buckets.length === 0 ? events.length : 0,
    };
  }

  const minGapPct = options.minGapPct ?? DEFAULT_MIN_GAP_PCT;
  const bucketCount = buckets.length;
  const firstBucketStart = buckets[0]!.start;
  const lastBucketEnd = buckets[bucketCount - 1]!.end;

  const visibleEvents: PositionedEventBand[] = [];
  let outOfRangeCount = 0;

  for (const event of events) {
    const start = event.start <= event.end ? event.start : event.end;
    const end = event.start <= event.end ? event.end : event.start;

    let startIndex = -1;
    let endIndex = -1;
    for (let i = 0; i < bucketCount; i++) {
      const bucket = buckets[i]!;
      if (start <= bucket.end && end >= bucket.start) {
        if (startIndex === -1) startIndex = i;
        endIndex = i;
      }
    }

    if (startIndex === -1 || endIndex === -1) {
      outOfRangeCount += 1;
      continue;
    }

    const leftPct = (startIndex / bucketCount) * 100;
    const widthPct = ((endIndex - startIndex + 1) / bucketCount) * 100;
    const spanDays = plainDateDaysBetween(start, end) + 1;

    visibleEvents.push({
      event,
      start,
      end,
      startIndex,
      endIndex,
      leftPct,
      widthPct,
      rightPct: leftPct + widthPct,
      spanDays,
      isMultiDay: spanDays > 1,
      clippedStart: start < firstBucketStart,
      clippedEnd: end > lastBucketEnd,
    });
  }

  visibleEvents.sort(
    (a, b) =>
      a.startIndex - b.startIndex ||
      b.endIndex - a.endIndex ||
      a.start.localeCompare(b.start) ||
      a.event.name.localeCompare(b.event.name) ||
      a.event.outingId.localeCompare(b.event.outingId),
  );

  const clusters: EventBandCluster[] = [];
  for (const band of visibleEvents) {
    const current = clusters[clusters.length - 1];
    const shouldMerge =
      current !== undefined &&
      (band.startIndex <= current.endIndex ||
        band.leftPct - current.rightPct < minGapPct);

    if (shouldMerge) {
      current.events.push(band);
      if (band.endIndex > current.endIndex) {
        current.endIndex = band.endIndex;
        current.widthPct =
          ((current.endIndex - current.startIndex + 1) / bucketCount) * 100;
        current.rightPct = current.leftPct + current.widthPct;
        current.bucketLabel = bucketSpanLabel(
          buckets,
          current.startIndex,
          current.endIndex,
        );
      }
      if (band.start < current.start) current.start = band.start;
      if (band.end > current.end) current.end = band.end;
      current.isCluster = current.events.length > 1;
      current.isMultiDay =
        current.isMultiDay || band.isMultiDay || current.start !== current.end;
      current.id = `${current.startIndex}:${current.endIndex}:${current.events.map((e) => e.event.outingId).join(",")}`;
    } else {
      clusters.push({
        id: `${band.startIndex}:${band.endIndex}:${band.event.outingId}`,
        events: [band],
        startIndex: band.startIndex,
        endIndex: band.endIndex,
        leftPct: band.leftPct,
        widthPct: band.widthPct,
        rightPct: band.rightPct,
        start: band.start,
        end: band.end,
        bucketLabel: bucketSpanLabel(buckets, band.startIndex, band.endIndex),
        isCluster: false,
        isMultiDay: band.isMultiDay,
      });
    }
  }

  return { clusters, visibleEvents, outOfRangeCount };
}
