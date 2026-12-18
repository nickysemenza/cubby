import { z } from "zod";

import { sha256Text } from "~/server/lib/sha256-text";

/**
 * A reading's `detail` mostly repeats its app and device, plus statistics that copy
 * the reading's own columns. Storage keeps the repeated text once per origin, drops
 * the copies and keeps only what is left. Every split is rebuilt and compared byte
 * for byte before it is used, so anything unusual is kept whole instead.
 */
const originKeys = new Set([
  "sourceRevision",
  "device",
  "sampleType",
  "aggregationStyle",
  "preferredUnit",
]);
const flag = { whole: 1, count: 2, sum: 4, statistics: 8 } as const;

interface Measurement {
  start: Date;
  end: Date;
  value: number | null;
}
interface StoredDetail {
  flags: number;
  extra: string | null;
}

const object = z.record(z.string(), z.unknown());
const parse = (text: string) => object.parse(JSON.parse(text));

const statistics = (row: Measurement) => ({
  average: row.value,
  max: row.value,
  min: row.value,
  mostRecent: row.value,
  mostRecentEnd: row.end.toISOString(),
  mostRecentStart: row.start.toISOString(),
});

export function joinDetail(
  row: Measurement & StoredDetail & { envelope: string },
): string {
  if (row.flags & flag.whole) return row.extra ?? "";
  const fields = {
    ...parse(row.envelope),
    ...(row.extra === null ? {} : parse(row.extra)),
    ...(row.flags & flag.count ? { count: 1 } : {}),
    ...(row.flags & flag.sum ? { cumulativeSum: row.value } : {}),
    ...(row.flags & flag.statistics
      ? { discreteStatistics: statistics(row) }
      : {}),
  };
  // The phone writes keys in sorted order.
  return JSON.stringify(
    Object.fromEntries(
      Object.entries(fields).sort(([a], [b]) => (a < b ? -1 : 1)),
    ),
  );
}

export function splitDetail(
  row: Measurement,
  detail: string,
): StoredDetail & { envelope: string } {
  const whole = { envelope: "{}", flags: flag.whole, extra: detail };
  let fields: Record<string, unknown>;
  try {
    fields = parse(detail);
  } catch {
    return whole;
  }
  const origin: [string, unknown][] = [];
  const rest: [string, unknown][] = [];
  // Object entries visit each flag-bearing field once.
  let flags = 0;
  for (const [key, value] of Object.entries(fields)) {
    if (originKeys.has(key)) origin.push([key, value]);
    else if (key === "count" && value === 1) flags += flag.count;
    else if (key === "cumulativeSum" && value !== null && value === row.value)
      flags += flag.sum;
    else if (
      key === "discreteStatistics" &&
      JSON.stringify(value) === JSON.stringify(statistics(row))
    )
      flags += flag.statistics;
    else rest.push([key, value]);
  }
  const split = {
    envelope: JSON.stringify(Object.fromEntries(origin)),
    flags,
    extra: rest.length ? JSON.stringify(Object.fromEntries(rest)) : null,
  };
  return joinDetail({ ...row, ...split }) === detail ? split : whole;
}

export interface Origin {
  source: string;
  unit: string | null;
  envelope: string;
}
export const originHash = (origin: Origin) =>
  sha256Text(JSON.stringify([origin.source, origin.unit, origin.envelope]));
