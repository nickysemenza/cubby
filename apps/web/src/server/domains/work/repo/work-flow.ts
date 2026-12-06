import { gapWorkClass } from "@cubby/schemas/kernel/stage";
import type { workFlow } from "@cubby/schemas/kernel/work-flow";
import {
  QUIET_HOURS_END,
  QUIET_HOURS_START,
} from "@cubby/shared/client-constants";
import { sql } from "drizzle-orm";
import type { z } from "zod";

import {
  householdDateTime,
  householdDaysAgo,
  HOUSEHOLD_TIMEZONE,
  shiftPlainDate,
} from "~/lib/household-date";
import { visibleFieldGapSql } from "~/server/ai/policy/field-rules";
import type { Database } from "~/server/db/database";
import { notDeleted } from "~/server/db/helpers/predicates";
import {
  openAskWorkWhere,
  openScopeWorkWhere,
} from "~/server/db/kernel-schema";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { workScopeStateSql } from "~/server/domains/run/repo/run-execution";
import { retryDoCall } from "~/server/lib/do-retry";
import { getHouseholdMachineryStub } from "~/server/machinery/client";
import type { PassHistoryEntry } from "~/server/machinery/household/rpc";

type WorkFlow = z.infer<typeof workFlow>;
type WorkFlowRow = WorkFlow["rows"][number];

const COVERAGE_BY_SOURCE = {
  gap: "Arrivals cover dated open gaps. Resolutions are not retained for gaps.",
  scope: "Arrivals cover currently dirty scopes. Resolutions are not retained.",
  ask: "Counts cover retained open Ask and recorded answer timestamps.",
  pass: "Counts cover retained Run timestamps and recent HouseholdMachineryDO pass completions.",
} as const satisfies Record<WorkFlowRow["source"], string>;

async function readMachineryPassHistory(
  sinceMs: number,
): Promise<PassHistoryEntry[]> {
  const stub = getHouseholdMachineryStub();
  if (!stub) return [];
  try {
    return await retryDoCall(() => stub.passHistory(sinceMs), {
      maxAttempts: 2,
    });
  } catch {
    return [];
  }
}

function bucketPassHistory(
  history: readonly PassHistoryEntry[],
  buckets: readonly {
    day: string;
    startMs: number;
    endMs: number;
    routineStartMs: number;
    routineEndMs: number;
  }[],
  observedAtMs: number,
): WorkFlowRow[] {
  const grouped = new Map<string, WorkFlowRow>();
  const startMs = buckets[0]?.startMs ?? observedAtMs;

  const record = (name: string, iso: string, resolved: boolean) => {
    const atMs = Date.parse(iso);
    if (!Number.isFinite(atMs) || atMs < startMs || atMs >= observedAtMs) {
      return;
    }
    const bucket = buckets.find((b) => atMs >= b.startMs && atMs < b.endMs);
    if (!bucket) return;
    const inRoutine =
      atMs >= bucket.routineStartMs && atMs < bucket.routineEndMs;
    const key = `background\u0000pass\u0000${name}\u0000pass_execution\u0000${bucket.day}`;
    let row = grouped.get(key);
    if (!row) {
      row = {
        population: "background",
        source: "pass",
        producer: name,
        cause: "pass_execution",
        day: bucket.day,
        coverage: COVERAGE_BY_SOURCE.pass,
        daily: { arrived: 0, resolved: 0 },
        routine: { arrived: 0, resolved: 0 },
      };
      grouped.set(key, row);
    }
    if (resolved) {
      row.daily.resolved = (row.daily.resolved ?? 0) + 1;
      if (inRoutine) {
        row.routine.resolved = (row.routine.resolved ?? 0) + 1;
      }
    } else {
      row.daily.arrived += 1;
      if (inRoutine) {
        row.routine.arrived += 1;
      }
    }
  };

  for (const entry of history) {
    record(entry.name, entry.startedAt, false);
    record(entry.name, entry.doneAt, true);
  }
  return [...grouped.values()];
}

/**
 * Household diagnostics from retained kernel rows, Run archive timestamps,
 * and HouseholdMachineryDO pass completion history.
 */
export async function readWorkFlow(
  db: Database,
  days: number,
  askFeatures: readonly string[],
  now = new Date(),
): Promise<WorkFlow> {
  const observedAt = now.toISOString();
  const observedAtMs = now.getTime();
  const buckets = Array.from({ length: days }, (_, index) => {
    const day = householdDaysAgo(days - index - 1, now);
    return {
      day,
      start: householdDateTime(day).toISOString(),
      end: householdDateTime(shiftPlainDate(day, 1)).toISOString(),
      routineStart: householdDateTime(day, QUIET_HOURS_END * 60).toISOString(),
      routineEnd: householdDateTime(day, QUIET_HOURS_START * 60).toISOString(),
    };
  });
  const start = buckets[0]?.start ?? observedAt;
  const startMs = Date.parse(start);
  const work = gapWorkClass.enum;
  const askRows = sql`
    SELECT a.feature, a."createdAt", NULL::timestamp AS "answeredAt"
    FROM "Ask" a JOIN features f USING (feature)
    WHERE ${openAskWorkWhere(sql`a.state`, sql`a."cancelledAt"`)}
      AND a."createdAt" >= ${start}::timestamp
    UNION ALL
    SELECT a.feature, a."createdAt", a."answeredAt"
    FROM features f
    CROSS JOIN LATERAL (
      SELECT "inputHash" FROM "Answer"
      WHERE feature=f.feature AND "createdAt" >= ${start}::timestamp
        AND "createdAt" < ${observedAt}::timestamp
      OFFSET 0
    ) answer
    JOIN "Ask" a USING ("inputHash")
    WHERE a."answeredAt" >= ${start}::timestamp AND a."cancelledAt" IS NULL
      AND NOT (${openAskWorkWhere(sql`a.state`, sql`a."cancelledAt"`)})`;

  const [sqlResult, history] = await Promise.all([
    repositoryQueries(db).execute<Omit<WorkFlowRow, "coverage">>(sql`
      WITH buckets AS (
        SELECT * FROM jsonb_to_recordset(${JSON.stringify(buckets)}::jsonb)
          AS b(day text, start timestamp, "end" timestamp,
            "routineStart" timestamp, "routineEnd" timestamp)
      ), features AS (
        SELECT jsonb_array_elements_text(${JSON.stringify(askFeatures)}::jsonb) AS feature
      ), events AS (
        SELECT ${"needs_you"}::text AS population,
          ${"gap"}::text AS source, s."scopeKind" AS producer,
          coalesce(stored.gap->>'holdKind', stored.gap->>'kind') AS cause,
          (stored.gap->>'since')::timestamptz AT TIME ZONE 'UTC' AS at, false AS resolved
        FROM ${workScopeStateSql()} s
        CROSS JOIN LATERAL jsonb_array_elements(s.gaps) stored(gap)
        WHERE ${openScopeWorkWhere(sql`s.gaps`, sql`s."mergedIntoKey"`)}
          AND stored.gap->>'since' IS NOT NULL
          AND ${visibleFieldGapSql(sql`s."scopeKind"`, sql`stored.gap`)}
          AND stored.gap->>'workClass' = ${work.member_hold} AND stored.gap->>'holdKind' IS NOT NULL
        UNION ALL
        SELECT ${"background"}, ${"scope"}, "scopeKind", ${"reconciliation"}, "createdAt", false
        FROM "ScopeDirty" WHERE "createdAt" >= ${start}::timestamp
        UNION ALL
        SELECT ${"background"}, ${"pass"}, r.purpose::text, ${"run_execution"}, event.at, event.resolved
        FROM "Run" r
        CROSS JOIN LATERAL (VALUES (r."createdAt", false), (r."endedAt", true)) event(at, resolved)
        WHERE ${notDeleted("r")} AND event.at >= ${start}::timestamp
        UNION ALL
        SELECT ${"background"}, ${"ask"}, a.feature, ${"answer"}, event.at, event.resolved
        FROM (${askRows}) a
        CROSS JOIN LATERAL (VALUES (a."createdAt", false), (a."answeredAt", true)) event(at, resolved)
        WHERE event.at >= ${start}::timestamp
      ), rollups AS (
        SELECT population, source, producer, cause, b.day,
          count(*) FILTER (WHERE NOT resolved)::int AS arrived,
          count(*) FILTER (WHERE resolved)::int AS resolved,
          count(*) FILTER (WHERE NOT resolved AND e.at >= b."routineStart" AND e.at < b."routineEnd")::int AS "routineArrived",
          count(*) FILTER (WHERE resolved AND e.at >= b."routineStart" AND e.at < b."routineEnd")::int AS "routineResolved"
        FROM events e JOIN buckets b ON e.at >= b.start AND e.at < b."end"
        WHERE e.at < ${observedAt}::timestamp
        GROUP BY population, source, producer, cause, b.day
      )
      SELECT population, source, producer, cause, day,
        jsonb_build_object('arrived', arrived, 'resolved', CASE WHEN source IN (${"pass"}, ${"ask"}) THEN resolved END) AS daily,
        jsonb_build_object('arrived', "routineArrived", 'resolved', CASE WHEN source IN (${"pass"}, ${"ask"}) THEN "routineResolved" END) AS routine
      FROM rollups ORDER BY population, producer, cause, day
      LIMIT 201
    `),
    readMachineryPassHistory(startMs),
  ]);

  const bucketBounds = buckets.map((bucket) => ({
    day: bucket.day,
    startMs: Date.parse(bucket.start),
    endMs: Date.parse(bucket.end),
    routineStartMs: Date.parse(bucket.routineStart),
    routineEndMs: Date.parse(bucket.routineEnd),
  }));
  const passRows = bucketPassHistory(history, bucketBounds, observedAtMs);

  const merged = new Map<string, WorkFlowRow>();
  for (const row of sqlResult.rows) {
    const key = `${row.population}\u0000${row.source}\u0000${row.producer}\u0000${row.cause}\u0000${row.day}`;
    merged.set(key, { ...row, coverage: COVERAGE_BY_SOURCE[row.source] });
  }
  for (const row of passRows) {
    const key = `${row.population}\u0000${row.source}\u0000${row.producer}\u0000${row.cause}\u0000${row.day}`;
    const existing = merged.get(key);
    if (!existing) {
      merged.set(key, row);
    } else {
      existing.daily.arrived += row.daily.arrived;
      existing.daily.resolved =
        (existing.daily.resolved ?? 0) + (row.daily.resolved ?? 0);
      existing.routine.arrived += row.routine.arrived;
      existing.routine.resolved =
        (existing.routine.resolved ?? 0) + (row.routine.resolved ?? 0);
    }
  }

  const ordered = [...merged.values()].sort(
    (a, b) =>
      a.population.localeCompare(b.population) ||
      a.producer.localeCompare(b.producer) ||
      a.cause.localeCompare(b.cause) ||
      a.day.localeCompare(b.day),
  );

  return {
    observedAt,
    timeZone: HOUSEHOLD_TIMEZONE,
    buckets,
    coverage: {
      needs_you:
        "Arrivals cover dated open gaps. Resolutions are not retained for gaps.",
      background:
        "Counts cover retained Ask, Run, scheduled pass and dirty scope timestamps. Dirty scope resolutions are not retained.",
    },
    rows: ordered.slice(0, 200),
    partial: sqlResult.rows.length > 200 || ordered.length > 200,
  };
}
