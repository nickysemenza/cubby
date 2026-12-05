import { systemActor } from "@cubby/schemas/context";
import { askState } from "@cubby/schemas/kernel/machinery";
import { runStatus } from "@cubby/schemas/run-fields";
import { sql } from "drizzle-orm";

import { quietHoursEnd } from "~/lib/household-date";
import type { Database } from "~/server/db";
import { notDeleted } from "~/server/db/helpers/predicates";
import { uuidArrayParam } from "~/server/db/helpers/query";
import {
  repositoryQueries,
  repositoryTransactionDatabase,
} from "~/server/db/repository-access.boundary";
import {
  preparedImportWaitingSql,
  runPassStalled,
} from "~/server/domains/run/repo/run-execution";
import { runWaitSql, runOwnsAsk } from "~/server/domains/run/repo/run-health";
import { wakeAtDeadline } from "~/server/kernel/wake";

export async function nudgeStalledRuns(db: Database, now = new Date()) {
  if (quietHoursEnd(now)) return 0;
  return repositoryTransactionDatabase(db, async (tx) => {
    const q = repositoryQueries(tx);
    const id = sql`r.id`;
    const recent = sql`EXISTS (SELECT FROM "RunControlEvent" e WHERE e."runId"=r.id AND e.action='watchdog_nudge' AND e."createdAt">now()-interval '30 minutes')`;
    const candidates = await q.execute<{
      id: string;
    }>(sql`SELECT r.id FROM "Run" r WHERE ${notDeleted("r")} AND r."retiredAt" IS NULL AND r.status=${runStatus.enum.running}
      AND ${runPassStalled(id, now, true).matches} AND NOT ${recent}
      AND NOT ${preparedImportWaitingSql({ id, purpose: sql`r.purpose`, status: sql`r.status` })}
      AND NOT EXISTS (${runWaitSql(id)})
      AND NOT EXISTS (SELECT FROM "Pass" p WHERE p."runId"=r.id AND p."claimDeadline">now() AND p."doneAt" IS NULL AND p."cancelledAt" IS NULL)
      AND NOT EXISTS (SELECT FROM "Ask" a WHERE ${runOwnsAsk(id)} AND a."cancelledAt" IS NULL AND (a."claimDeadline">now() OR a.state=${askState.enum.unknown}))
      ORDER BY r.id FOR NO KEY UPDATE OF r SKIP LOCKED`);
    if (!candidates.rows.length) return 0;
    // Recheck on a fresh statement snapshot after taking each Run lock.
    const events = await q.execute<{
      id: string;
    }>(sql`INSERT INTO "RunControlEvent" ("runId",action,"controllerUserId","controllerName")
      SELECT r.id,'watchdog_nudge',${systemActor().userId},'Cubby watchdog' FROM "Run" r
      WHERE r.id=ANY(${uuidArrayParam(candidates.rows.map((row) => row.id))}) AND NOT ${recent} RETURNING id`);
    if (events.rows.length)
      await wakeAtDeadline(tx, new Date(0), "kernel.cron-watchdog");
    return events.rows.length;
  });
}
