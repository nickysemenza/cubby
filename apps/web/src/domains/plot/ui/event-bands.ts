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
}

// Merge nearby bands so dense timelines keep individual records reachable.
const MIN_GAP_PCT = 1.5;

export function normalizedEventSpan(event: PlotEventRecord): {
  start: string;
  end: string;
} {
  return event.start <= event.end
    ? { start: event.start, end: event.end }
    : { start: event.end, end: event.start };
}

function bucketSpanLabel(
  buckets: readonly PlotBucket[],
  startIndex: number,
  endIndex: number,
): string {
  const first = buckets[startIndex]!;
  if (startIndex === endIndex) return first.label;
  return `${first.label} – ${buckets[endIndex]!.label}`;
}

/**
 * Project dated outings onto the chart's shared bucket spine and cluster
 * overlapping or crowded bands. Events stay on their own calendar strip and
 * never enter metric calculations.
 */
export function buildEventBandsLayout(
  events: readonly PlotEventRecord[],
  buckets: readonly PlotBucket[],
): EventBandsLayout {
  if (buckets.length === 0 || events.length === 0) {
    return {
      clusters: [],
      visibleEvents: [],
    };
  }

  const bucketCount = buckets.length;
  const firstBucketStart = buckets[0]!.start;
  const lastBucketEnd = buckets[bucketCount - 1]!.end;

  const visibleEvents: PositionedEventBand[] = [];

  for (const event of events) {
    const { start, end } = normalizedEventSpan(event);

    let startIndex = -1;
    let endIndex = -1;
    for (let i = 0; i < bucketCount; i++) {
      const bucket = buckets[i]!;
      if (start <= bucket.end && end >= bucket.start) {
        if (startIndex === -1) startIndex = i;
        endIndex = i;
      }
    }

    if (startIndex === -1) continue;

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
        band.leftPct - current.rightPct < MIN_GAP_PCT);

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
      current.isCluster = true;
      current.isMultiDay =
        current.isMultiDay || band.isMultiDay || current.start !== current.end;
    } else {
      clusters.push({
        id: "",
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

  for (const cluster of clusters) {
    cluster.id = `${cluster.startIndex}:${cluster.endIndex}:${cluster.events.map((e) => e.event.outingId).join(",")}`;
  }

  return { clusters, visibleEvents };
}
