import { humanize } from "@cubby/schemas/values/text-case";
import { sql } from "drizzle-orm";

import type { RunEvaluationsOut } from "~/contracts/run-detail.contract";
import type { Database } from "~/server/db";
import { getDb } from "~/server/db/helpers/core";
import { resolveOrThrow } from "~/server/generic/shortcode/repo/shortcode-resolver";

/** Run detail describes its requested model calls directly from `AiUsage` (ADR 0036). */
export async function readRunEvaluationsByCode(
  db: Database,
  code: string,
  failedOnly: boolean,
): Promise<RunEvaluationsOut> {
  const runId = await resolveOrThrow(db, "run", code);
  const now = new Date();
  const rows = await getDb(db).execute<{
    id: string;
    feature: string;
    status: string;
    createdAt: string;
    error: string | null;
    entity: string | null;
    recordCode: string | null;
  }>(sql`
    SELECT u.id::text AS id, u.feature, u.status, u."createdAt", u."errorMessage" AS error,
      e.kind AS entity, e.shortcode AS "recordCode"
    FROM "AiUsage" u
    LEFT JOIN "Entity" e ON e.id = u."entityId" AND e.kind = u."entityKind"
    WHERE u."runId" = ${runId}::uuid
    ORDER BY u."createdAt" DESC, u.id
    LIMIT 200`);
  const byKind = new Map<string, RunEvaluationsOut["byKind"][number]>();
  const recent: RunEvaluationsOut["recent"] = [];
  let pace = 0;
  let lastCompletedAt: string | null = null;
  for (const row of rows.rows) {
    const answered = row.status === "success";
    const failed = !answered;
    const key = `${row.entity}:${row.feature}`;
    const group = byKind.get(key) ?? {
      featureLabel: humanize(row.feature.replace(/[._:-]+/g, " ")),
      entity: row.entity,
      feature: row.feature,
      waiting: 0,
      completed: 0,
      failed: 0,
      obsolete: 0,
      cancelled: 0,
    };
    if (answered) group.completed++;
    else group.failed++;
    byKind.set(key, group);
    const at = new Date(row.createdAt).toISOString();
    if (answered) {
      if (!lastCompletedAt || at > lastCompletedAt) lastCompletedAt = at;
      if (new Date(at).getTime() > now.getTime() - 5 * 60_000) pace++;
    }
    if (recent.length < 40 && (failedOnly ? failed : true)) {
      recent.push({
        id: row.id,
        entity: row.entity,
        recordCode: row.recordCode,
        feature: row.feature,
        state: answered ? "answered" : "failed",
        candidates: null,
        reason: null,
        error: row.error,
        settledAt: at,
      });
    }
  }
  return {
    measuredAt: now.toISOString(),
    pace: { windowMinutes: 5, completedPerMinute: pace / 5, lastCompletedAt },
    roster: null,
    byKind: [...byKind.values()],
    recent,
  };
}
