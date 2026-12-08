import { sql } from "drizzle-orm";
import { z } from "zod";

import { repositoryQueries } from "~/server/db/repository-access.boundary";

import { passPageLimit } from "./context";
import { retireDeadFieldKeys } from "./dead-field-keys";
import { settleDeadRecordKeys } from "./dead-record-keys";
import { definePass } from "./define";
import { markDirty } from "./dirty";
import { productionKernel } from "./kernel";
import { wakeAfterCommit } from "./wake";

const PAGE_SIZE = 200;
const after = z.object({ kind: z.string(), key: z.string() });

/**
 * Recheck the scopes holding a gap from an older revision of its cause. A
 * reconciler bumps `causes[cause]` after a producer fix; a visit stamps the
 * current revision, so a visited scope leaves the selection. Admission is an
 * ordinary visit, so accepted inputs stand (ADR 0032), and a scope already
 * queued keeps its queued work and reason. Each page also retires a bounded
 * batch of `fields` keys, then settles a bounded batch of other scopes' keys,
 * left active on removed records.
 */
export const recheckCausePass = definePass({
  name: "kernel.recheck-cause",
  async run(_db, cursor, claim) {
    const { registry } = await productionKernel();
    const revisions = [...registry.reconcilers.values()].flatMap((reconciler) =>
      Object.entries(reconciler.causes ?? {}).map(([cause, rev]) => ({
        kind: reconciler.scope,
        cause,
        rev,
      })),
    );
    const from = after.safeParse(cursor).data;
    const limit = passPageLimit(PAGE_SIZE);
    return claim.fenced(async (tx) => {
      const q = repositoryQueries(tx);
      const swept =
        (await retireDeadFieldKeys(tx, registry, { limit })) >= limit ||
        (await settleDeadRecordKeys(tx, registry, { limit })) >= limit;
      if (!revisions.length) return { cursor: null, done: !swept };
      const { rows } = await q.execute<{ kind: string; key: string }>(sql`
        WITH revision AS (
          SELECT * FROM jsonb_to_recordset(${JSON.stringify(revisions)}::jsonb)
            AS r(kind text, cause text, rev int)
        )
        SELECT s."scopeKind" AS kind, s."scopeKey" AS key
        FROM "ScopeState" s
        WHERE s."mergedIntoKey" IS NULL
          AND ${from ? sql`(s."scopeKind", s."scopeKey") > (${from.kind}, ${from.key})` : sql`true`}
          AND EXISTS (SELECT FROM revision r WHERE r.kind = s."scopeKind"
            AND s.gaps @> jsonb_build_array(jsonb_build_object('cause', r.cause))
            AND NOT s.gaps @> jsonb_build_array(jsonb_build_object('cause', r.cause, 'causeRev', r.rev)))
          AND NOT EXISTS (SELECT FROM "ScopeDirty" d
            WHERE d."scopeKind" = s."scopeKind" AND d."scopeKey" = s."scopeKey")
        ORDER BY s."scopeKind", s."scopeKey"
        LIMIT ${limit}`);
      if (rows.length) {
        await markDirty(q, registry, {
          keys: [],
          discovers: rows,
          reason: "cause-recheck",
          routine: true,
        });
        await wakeAfterCommit(tx, { routine: true });
      }
      const last = rows.at(-1);
      if (rows.length >= limit && last) return { cursor: last, done: false };
      return { cursor: null, done: !swept };
    });
  },
});
