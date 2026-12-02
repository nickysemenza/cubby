import type { ActorContext } from "@cubby/schemas/context";
import { sql } from "drizzle-orm";

import type { Database } from "~/server/db/database";
import {
  repositoryHouseholdWriteDatabase,
  repositoryQueries,
} from "~/server/db/repository-access.boundary";
import { readBackgroundWork } from "~/server/domains/work/repo/background-work-read";
import { promotedPassCursorSql } from "~/server/kernel/pass-timing";
import { wakeAfterCommit } from "~/server/kernel/wake";

import { passCanRunNow, scopeCanRunNow } from "./background-work-admission";

/** Promote just the observed queue row. The normal runner owns claims and execution. */
export function runBackgroundWorkNow(
  db: Database,
  actor: ActorContext,
  itemId: string,
) {
  return repositoryHouseholdWriteDatabase(db, async (tx) => {
    const q = repositoryQueries(tx);
    const refused = { started: false };
    const page = await readBackgroundWork(tx, actor, { itemId, limit: 2 });
    const [item] = page.items;
    if (page.items.length !== 1 || !item?.canRunNow || item.id !== itemId)
      return refused;

    const promoted =
      item.kind === "scope" && item.record && item.record.entity !== "run"
        ? await q.execute<{ promoted: number }>(sql`
          WITH candidate AS MATERIALIZED (
            SELECT "scopeKind", "scopeKey" FROM "ScopeDirty"
            WHERE md5('scope:' || "scopeKind" || ':' || "scopeKey") = ${itemId} LIMIT 2
          )
          UPDATE "ScopeDirty" d SET "admittedAt" = now() FROM candidate c
          WHERE (SELECT count(*) FROM candidate) = 1 AND d."scopeKind" = c."scopeKind" AND d."scopeKey" = c."scopeKey"
            AND ${scopeCanRunNow(sql`d`, sql`now()`)}
          RETURNING 1 AS promoted`)
        : item.kind === "pass" && item.run
          ? await q.execute<{ promoted: number }>(sql`
            UPDATE "Pass" p SET cursor = ${promotedPassCursorSql(sql`p.cursor`)}
            FROM "Run" r WHERE r.shortcode = ${item.run.id} AND r.id = p."runId"
              AND md5('pass:' || p.name || ':' || p.key) = ${itemId}
              AND ${passCanRunNow(sql`p`, sql`now()`, actor.userId)}
            RETURNING 1 AS promoted`)
          : null;
    if (!promoted?.rows.length) return refused;
    await wakeAfterCommit(tx);
    return { started: true };
  });
}
