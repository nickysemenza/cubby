import { askState } from "@cubby/schemas/kernel/machinery";
import { sql, type SQL } from "drizzle-orm";

import type { Database } from "~/server/db/database";
import {
  repositoryAfterCommit,
  repositoryQueries,
  repositoryTransactionDatabase,
} from "~/server/db/repository-access.boundary";
import { scheduleMachineryPass } from "~/server/kernel/api";
import { withdrawUnknownAsks } from "~/server/kernel/ask-retry-publication";
import { rawError } from "~/server/kernel/claim";
import { enterWriteTransaction } from "~/server/kernel/gate";
import { isoText } from "~/server/kernel/sql-time";
import { retryDoCall } from "~/server/lib/do-retry";
import { getRunStub } from "~/server/machinery/client";

import {
  currentHostedTurnOwnerSql as currentOwner,
  hostedTurnOwnerSql as owner,
  obsoleteHostedTurnSql as obsoleteTurn,
  openHostedTurnSql as openTurn,
  PURCHASE_AGENT_TURN_FEATURE,
} from "./hosted-turn-predicates";

export { PURCHASE_AGENT_TURN_FEATURE };
export const HOSTED_TURN_RETIREMENT_PASS = "runs.retire-hosted-turns" as const;

/** Read the state of candidate turns through the Ask and Run primary keys. */
export function retiringHostedTurnsFor(candidateIds: SQL): SQL {
  return sql`
    SELECT a.id FROM (${candidateIds}) candidate
    JOIN LATERAL (
      SELECT a.id, a.input, a.state, a."claimDeadline" FROM "Ask" a
      WHERE a.id = candidate.id AND ${openTurn}
      OFFSET 0
    ) a ON true
    LEFT JOIN LATERAL (
      SELECT r.id, r.status, r."dispatchEventId", r."deletedAt", r."retiredAt", r."commitSeq"
      FROM "Run" r WHERE ${owner} OFFSET 0
    ) r ON true
    WHERE ${obsoleteTurn}`;
}

/** Under the publication gate, serialize a late answer with changes to its Run. */
export async function hostedTurnCanPublish(db: Database, askId: string) {
  const { rows } = await repositoryQueries(db).execute<{ allowed: number }>(sql`
    SELECT 1 AS allowed FROM "Run" r JOIN "Ask" a ON ${owner}
    WHERE a.id = ${askId}::uuid AND ${currentOwner} FOR SHARE OF r NOWAIT`);
  return rows.length > 0;
}

export async function hasObsoleteHostedTurns(db: Database): Promise<boolean> {
  const { rows } = await repositoryQueries(db).execute<{ found: boolean }>(sql`
    SELECT true AS found FROM "Ask" a LEFT JOIN "Run" r ON ${owner}
    WHERE ${openTurn} AND ${obsoleteTurn} LIMIT 1`);
  return rows.length > 0;
}

export type RetiringTurn = {
  id: string;
  hash: string;
  state: string;
  token: string | null;
  liveUntil: string | null;
  obsolete: boolean;
};
const retainedAnswer = rawError(
  new Error(
    "Hosted turn retired with its answer retained in the response cache",
  ),
);

export async function readHostedTurnPage(
  db: Database,
  after: string | null,
  limit: number,
): Promise<RetiringTurn[]> {
  // Materialize the open-Ask index range before ordering by id. The primary
  // key also contains every historical Answer and cancelled turn.
  const { rows } = await repositoryQueries(db).execute<RetiringTurn>(sql`
    WITH open AS MATERIALIZED (
      SELECT a.id, a.input, a."inputHash", a.state, a."claimToken", a."claimDeadline"
      FROM "Ask" a WHERE ${openTurn}
        ${after ? sql`AND a.id > ${after}::uuid` : sql``}
    ), page AS (
      SELECT * FROM open ORDER BY id LIMIT ${limit}
    )
    SELECT a.id, a."inputHash" AS hash, a.state, a."claimToken" AS token,
      ${isoText(sql`CASE WHEN a."claimDeadline" > now() THEN a."claimDeadline" END`)} AS "liveUntil",
      ${obsoleteTurn} AS obsolete
    FROM page a LEFT JOIN "Run" r ON ${owner} ORDER BY a.id`);
  return rows;
}

/** Cache probes are complete. Fence the observed attempt again under the gate. */
export async function cancelObsoleteHostedTurns(
  db: Database,
  ready: readonly (RetiringTurn & { cached: boolean })[],
): Promise<number> {
  return repositoryTransactionDatabase(db, async (tx) => {
    const q = repositoryQueries(tx);
    await enterWriteTransaction(q, {
      lane: null,
      mode: "background",
      nonblockingGate: true,
    });
    const { rows: closed } = await q.execute<{ id: string; state: string }>(sql`
      WITH checked AS MATERIALIZED (
        SELECT a.id, page.cached FROM jsonb_to_recordset(${JSON.stringify(ready)}::jsonb)
          AS page(id uuid, state text, token uuid, cached boolean)
        JOIN "Ask" a ON a.id = page.id LEFT JOIN "Run" r ON ${owner}
        WHERE ${openTurn} AND ${obsoleteTurn} AND a.state = page.state
          AND a."claimToken" IS NOT DISTINCT FROM page.token
          AND NOT coalesce(a."claimDeadline" > now(), false)
        ORDER BY a.id FOR UPDATE OF a SKIP LOCKED
      ), closed AS (
        UPDATE "Ask" a SET "cancelledAt" = now(), "updatedAt" = now(),
          "claimToken" = NULL, "claimDeadline" = NULL, "waitCause" = NULL,
          "lastError" = ((CASE WHEN checked.cached THEN ${retainedAnswer}::jsonb ELSE '{}'::jsonb END)
            || jsonb_build_object('hostedTurnRetired', true, 'priorError', a."lastError"))::text
        FROM checked WHERE a.id = checked.id RETURNING a.id, a.state, a."cancelledAt"
      ), waiters AS (
        UPDATE "AskScope" s SET "cancelledAt" = closed."cancelledAt"
        FROM closed WHERE s."askId" = closed.id AND s."cancelledAt" IS NULL
      )
      SELECT id, state FROM closed`);
    await withdrawUnknownAsks(
      tx,
      closed
        .filter((row) => row.state === askState.enum.unknown)
        .map((row) => row.id),
      true,
    );
    return closed.length;
  });
}

/** Stop execution immediately. Hosted Ask cache work starts after this commit. */
export async function stopRunExecution(
  db: Database,
  runId: string,
  mode: "pause" | "ended",
) {
  await repositoryTransactionDatabase(db, async (tx) => {
    await requestHostedTurnRetirement(tx, true);
    await repositoryAfterCommit(tx, async () => {
      const stub = getRunStub(runId);
      if (!stub) return;
      await retryDoCall(
        () =>
          mode === "pause"
            ? stub.pause("member_paused")
            : stub.cancel({ reason: "run_ended" }),
        { maxAttempts: 2 },
      ).catch(() => {
        // SILENT: RunDO stop signal is best-effort; Neon status/generation fences the next turn.
      });
    });
  });
}

/** Arm the existing pass in the transaction that changes the Run. */
export async function requestHostedTurnRetirement(
  db: Database,
  memberRequested = false,
) {
  await scheduleMachineryPass(db, HOSTED_TURN_RETIREMENT_PASS, {
    memberRequested,
  });
}
