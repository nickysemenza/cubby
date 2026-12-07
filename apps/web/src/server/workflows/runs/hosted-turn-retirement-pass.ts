import { z } from "zod";

import { askResponseClaims } from "~/server/ai/response-cache";
import type { Database } from "~/server/db";
import {
  cancelObsoleteHostedTurns,
  hasObsoleteHostedTurns,
  HOSTED_TURN_RETIREMENT_PASS,
  readHostedTurnPage,
  type RetiringTurn,
} from "~/server/domains/run/repo/run-work-retirement";
import { kernelSliceExpired, passPageLimit } from "~/server/kernel/context";
import { definePass, type PassResult } from "~/server/kernel/declare";
import { backoffMs } from "~/server/kernel/pass-timing";

const retirementCursor = z.object({
  after: z.uuid().nullable(),
  retryAt: z.number().nullable(),
  cacheFailures: z.number().int().nonnegative().optional(),
  cacheBlocked: z.boolean().optional(),
});

/** Read at most four cache entries concurrently, with no transaction open. */
export async function retireHostedTurnPage(
  db: Database,
  cursor: z.output<typeof retirementCursor>,
): Promise<PassResult> {
  const limit = passPageLimit(32);
  const rows = await readHostedTurnPage(db, cursor.after, limit + 1);
  const ready: (RetiringTurn & { cached: boolean })[] = [];
  const misses: { hash: string; token: string }[] = [];
  let visited = 0;
  let retryAt = cursor.retryAt ?? Infinity;
  const cacheFailures = cursor.cacheFailures ?? 0;
  let cacheBlocked = cursor.cacheBlocked ?? false;
  try {
    while (visited < Math.min(rows.length, limit) && !kernelSliceExpired()) {
      const batch = rows.slice(visited, Math.min(visited + 4, limit));
      await Promise.all(
        batch.map(async (row) => {
          if (!row.obsolete) return;
          if (row.liveUntil) {
            retryAt = Math.min(retryAt, Date.parse(row.liveUntil));
            return;
          }
          const claim = await askResponseClaims.claim(row.hash).catch(() => {
            // SILENT: A failed probe cannot prove absence. A timed page rechecks.
            return null;
          });
          if (!claim || claim.kind === "busy") {
            cacheBlocked = true;
            return;
          }
          if (claim.kind === "claimed")
            misses.push({ hash: row.hash, token: claim.token });
          ready.push({ ...row, cached: claim.kind === "hit" });
        }),
      );
      visited += batch.length;
    }
    if (ready.length) {
      const retired = await cancelObsoleteHostedTurns(db, ready);
      if (retired < ready.length)
        retryAt = Math.min(retryAt, Date.now() + backoffMs(1));
    }
  } finally {
    await Promise.all(
      misses.map(({ hash, token }) =>
        askResponseClaims.release(hash, token).catch(() => {
          // SILENT: An unreleased claim expires on its cache lease.
        }),
      ),
    );
  }
  if (visited < rows.length)
    return {
      cursor: {
        after: rows[visited - 1]?.id ?? cursor.after,
        retryAt: Number.isFinite(retryAt) ? retryAt : null,
        cacheFailures,
        cacheBlocked,
      },
      done: false,
    };
  if (cacheBlocked) {
    // Let the cache recover before probing again, even if a Run ends meanwhile.
    retryAt = Date.now() + backoffMs(cacheFailures + 1);
  }
  if (Number.isFinite(retryAt))
    return {
      cursor: {
        after: null,
        retryAt: null,
        cacheFailures: cacheBlocked ? cacheFailures + 1 : 0,
      },
      done: false,
      availableAt: new Date(retryAt),
      waitCause: "in_flight",
    };
  // A start between unclaimed pages can land behind the cursor. A start
  // after this check records a new scan while this page owns the Pass claim.
  if (await hasObsoleteHostedTurns(db))
    return { cursor: { after: null, retryAt: null }, done: false };
  return { cursor: null, done: true };
}

export const hostedTurnRetirementPass = definePass({
  name: HOSTED_TURN_RETIREMENT_PASS,
  activeStart: "restart",
  retryExhausted: true,
  run(db, cursor) {
    return retireHostedTurnPage(
      db,
      retirementCursor.safeParse(cursor).data ?? { after: null, retryAt: null },
    );
  },
});
