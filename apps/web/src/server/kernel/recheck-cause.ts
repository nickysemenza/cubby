import { sql } from "drizzle-orm";
import { z } from "zod";

import type { Database } from "~/server/db/database";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { retireObsoleteShipmentPacketGaps } from "~/server/domains/shipment/repo/packet-gaps";

import { MAX_SCOPE_ATTEMPTS } from "./claim";
import { passPageLimit } from "./context";
import { retireDeadFieldKeys } from "./dead-field-keys";
import { settleDeadRecordKeys } from "./dead-record-keys";
import { definePass } from "./define";
import { markDirty } from "./dirty";
import { productionKernel } from "./kernel";
import type { KernelRegistry } from "./registry";
import { wakeAfterCommit } from "./wake";

const PAGE_SIZE = 200;
const after = z.object({ kind: z.string(), key: z.string() });

/**
 * Revive up to `limit` dirty scopes a failure parked (a deterministic error at
 * `infinity`, or exhausted attempts on hourly retry) whose last visit ran an
 * older version of their reconciler: a version bump ships the fix they wait
 * for. The same statement stamps the current version on the scope's state, so
 * a bump revives each scope at most once, whichever path parked it. Probe
 * waits keep their own release. Returns how many scopes it revived.
 */
export async function reviveParkedScopes(
  tx: Database,
  registry: KernelRegistry,
  { limit }: { limit: number },
): Promise<number> {
  const versions = [...registry.reconcilers.values()].map((reconciler) => ({
    kind: reconciler.scope,
    version: reconciler.version,
  }));
  if (!versions.length) return 0;
  const parked = sql`d."claimToken" IS NULL AND d."waitCause" IS NULL
    AND (d."availableAt" = 'infinity'::timestamp OR d.attempts >= ${MAX_SCOPE_ATTEMPTS})`;
  const { rows } = await repositoryQueries(tx).execute<{ kind: string }>(sql`
    WITH reconciler AS (
      SELECT * FROM jsonb_to_recordset(${JSON.stringify(versions)}::jsonb)
        AS r(kind text, version int)
    ), picked AS (
      SELECT d."scopeKind" AS kind, d."scopeKey" AS key, r.version
      FROM "ScopeDirty" d
      JOIN reconciler r ON r.kind = d."scopeKind"
      JOIN "ScopeState" s ON s."scopeKind" = d."scopeKind" AND s."scopeKey" = d."scopeKey"
      WHERE ${parked} AND s."mergedIntoKey" IS NULL AND s.version < r.version
      ORDER BY d."scopeKind", d."scopeKey"
      LIMIT ${limit}
    ), revived AS (
      UPDATE "ScopeDirty" d SET attempts = 0, "availableAt" = now(),
        "waitCause" = NULL, "lastError" = NULL, "updatedAt" = now()
      FROM picked
      WHERE d."scopeKind" = picked.kind AND d."scopeKey" = picked.key AND ${parked}
      RETURNING picked.kind, picked.key, picked.version
    )
    UPDATE "ScopeState" s SET version = revived.version
    FROM revived
    WHERE s."scopeKind" = revived.kind AND s."scopeKey" = revived.key
    RETURNING s."scopeKind" AS kind`);
  return rows.length;
}

/**
 * Recheck the scopes holding a gap from an older revision of its cause. A
 * reconciler bumps `causes[cause]` after a producer fix; a visit stamps the
 * current revision, so a visited scope leaves the selection. Admission is an
 * ordinary visit, so accepted inputs stand (ADR 0032), and a scope already
 * queued keeps its queued work and reason. Each page first revives a bounded
 * batch of scopes a failure parked under an older reconciler version
 * (`reviveParkedScopes`), and also retires a bounded
 * batch of `fields` keys, then settles a bounded batch of other scopes' keys,
 * left active on removed records, then retires a bounded batch of
 * `shipmentPacket` work publications whose question no longer stands.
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
      const revived = await reviveParkedScopes(tx, registry, { limit });
      if (revived) await wakeAfterCommit(tx);
      const swept =
        revived >= limit ||
        (await retireDeadFieldKeys(tx, registry, { limit })) >= limit ||
        (await settleDeadRecordKeys(tx, registry, { limit })) >= limit ||
        (await retireObsoleteShipmentPacketGaps(tx, { limit })) >= limit;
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
