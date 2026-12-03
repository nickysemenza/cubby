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
import type { Database } from "~/server/db/database";
import {
  openAskWorkWhere,
  openScopeWorkWhere,
} from "~/server/db/kernel-schema";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { classifiedGapSql } from "~/server/kernel/held-gap-classification";

type WorkFlow = z.infer<typeof workFlow>;

/**
 * Household diagnostics from retained kernel rows. A gap that left ScopeState
 * has no episode receipt. A Pass can replace its prior completion.
 */
export async function readWorkFlow(
  db: Database,
  days: number,
  askFeatures: readonly string[],
  now = new Date(),
): Promise<WorkFlow> {
  const observedAt = now.toISOString();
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
  const gap = classifiedGapSql(
    sql`stored.gap`,
    sql`s."scopeKind"`,
    sql`s."scopeKey"`,
    sql`d.difference`,
  );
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
  const { rows } = await repositoryQueries(db).execute<
    WorkFlow["rows"][number]
  >(sql`
    WITH buckets AS (
      SELECT * FROM jsonb_to_recordset(${JSON.stringify(buckets)}::jsonb)
        AS b(day text, start timestamp, "end" timestamp,
          "routineStart" timestamp, "routineEnd" timestamp)
    ), features AS (
      SELECT jsonb_array_elements_text(${JSON.stringify(askFeatures)}::jsonb) AS feature
    ), events AS (
      SELECT CASE WHEN g.gap->>'workClass' = ${work.member_hold} THEN ${"needs_you"}::text
        ELSE ${"agent_work"}::text END AS population,
        ${"gap"}::text AS source, s."scopeKind" AS producer,
        coalesce(g.gap->>'holdKind', g.gap->>'kind') AS cause,
        (stored.gap->>'since')::timestamptz AT TIME ZONE 'UTC' AS at, false AS resolved
      FROM "ScopeState" s
      LEFT JOIN "Drift" d USING ("scopeKind", "scopeKey")
      CROSS JOIN LATERAL jsonb_array_elements(s.gaps) stored(gap)
      CROSS JOIN LATERAL (${gap}) g
      WHERE ${openScopeWorkWhere(sql`s.gaps`, sql`s."mergedIntoKey"`)}
        AND stored.gap->>'since' IS NOT NULL
        AND (g.gap->>'workClass' = ${work.agent_work}
          OR (g.gap->>'workClass' = ${work.member_hold} AND g.gap->>'holdKind' IS NOT NULL))
      UNION ALL
      SELECT ${"background"}, ${"scope"}, "scopeKind", ${"reconciliation"}, "createdAt", false
      FROM "ScopeDirty" WHERE "createdAt" >= ${start}::timestamp
      UNION ALL
      SELECT ${"background"}, ${"pass"}, p.name, ${"pass_execution"}, event.at, event.resolved
      FROM "Pass" p
      CROSS JOIN LATERAL (VALUES (p."createdAt", false), (p."doneAt", true)) event(at, resolved)
      WHERE event.at >= ${start}::timestamp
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
  `);
  return {
    observedAt,
    timeZone: HOUSEHOLD_TIMEZONE,
    buckets,
    coverage: {
      needs_you:
        "Arrivals cover dated open gaps. Resolutions are not retained for gaps.",
      agent_work:
        "Arrivals cover dated open gaps. Resolutions are not retained for gaps.",
      background:
        "Counts cover retained Ask, Pass and dirty scope timestamps. Dirty scope resolutions are not retained.",
    },
    rows: rows.slice(0, 200).map((row) => ({
      ...row,
      coverage: {
        gap: "Arrivals cover dated open gaps. Resolutions are not retained for gaps.",
        scope:
          "Arrivals cover currently dirty scopes. Resolutions are not retained.",
        ask: "Counts cover retained open Ask and recorded answer timestamps.",
        pass: "Counts cover retained Pass timestamps. Earlier episodes may have been overwritten.",
      }[row.source],
    })),
    partial: rows.length > 200,
  };
}
