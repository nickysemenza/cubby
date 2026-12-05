import { askState } from "@cubby/schemas/kernel/machinery";
import { runStatus } from "@cubby/schemas/run-fields";
import { ENDED_RUN_STATUSES } from "@cubby/schemas/run-work-progress";
import { sql, type SQL } from "drizzle-orm";

import type { Database } from "~/server/db/database";
import { textArrayParam } from "~/server/db/helpers/array-param";
import { notDeleted } from "~/server/db/helpers/predicates";
import { openAskWorkWhere } from "~/server/db/kernel-schema";
import {
  repositoryAfterCommit,
  repositoryQueries,
  repositoryTransactionDatabase,
} from "~/server/db/repository-access.boundary";
import { RUN_EXECUTE_PASS } from "~/server/domains/run/repo/run-execution";
import { withdrawUnknownAsks } from "~/server/kernel/ask-retry-publication";
import { rawError } from "~/server/kernel/claim";
import { passPageLimit } from "~/server/kernel/context";
import { enterWriteTransaction } from "~/server/kernel/gate";
import { isoText } from "~/server/kernel/sql-time";
import { retryDoCall } from "~/server/lib/do-retry";
import { getRunStub, hasRunActorBinding } from "~/server/machinery/client";

export const HOSTED_TURN_RETIREMENT_PASS = "runs.retire-hosted-turns";
export const PURCHASE_AGENT_TURN_FEATURE = "purchase.agent-turn";

const ownerId = sql`a.input#>>'{input,runId}'`;
const owner = sql`r.id = CASE WHEN pg_input_is_valid(${ownerId}, ${"uuid"}) THEN (${ownerId})::uuid END`;
// Statement-history Asks are hosted by their own Pass, outside Run retirement.
const openTurn = sql`a.feature = ${PURCHASE_AGENT_TURN_FEATURE} AND a.hosted AND ${openAskWorkWhere(sql`a.state`, sql`a."cancelledAt"`)}`;
const openExecution = sql`(EXISTS (SELECT FROM "Pass" p
  WHERE p.name = ${RUN_EXECUTE_PASS} AND p.key = r.id::text
    AND p."doneAt" IS NULL AND p."cancelledAt" IS NULL AND p.attempts < p."maxAttempts")
  OR (r."commitSeq" IS NOT NULL AND r.status = ${runStatus.enum.running}
    AND ${notDeleted("r")} AND r."retiredAt" IS NULL))`;
const sameGeneration = sql`a.input#>>'{input,generation}' = r."dispatchEventId"::text`;
const ended = sql`r.status = ANY(${textArrayParam(ENDED_RUN_STATUSES)})`;
// A member pause closes its Pass and resume dispatches a new generation.
// System pauses with an open Pass can still replay the same turn.
const currentOwner = sql`${sameGeneration} AND ${notDeleted("r")} AND r."retiredAt" IS NULL
  AND NOT (${ended})
  AND (r.status NOT IN (${runStatus.enum.paused}, ${runStatus.enum.paused_auth}, ${runStatus.enum.paused_offline}) OR ${openExecution})`;
const obsoleteTurn = sql`(NOT coalesce(${currentOwner}, false)
  OR (a.state = ${askState.enum.unknown} AND NOT coalesce(a."claimDeadline" > now(), false)
    AND NOT ${openExecution}))`;

// includes-deleted: a deleted Run also retires its hosted turns.
export const hostedTurnRetiringSql = (id: SQL): SQL => sql`EXISTS (
  SELECT FROM (
    SELECT a.id FROM "Ask" a LEFT JOIN "Run" r ON ${owner}
    WHERE ${openTurn} AND ${obsoleteTurn}
  ) retiring WHERE retiring.id = ${id})`;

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

export function hostedTurnRetired(lastError: string | null): boolean {
  return lastError?.includes('"hostedTurnRetired": true') ?? false;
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
    const q = repositoryQueries(tx);
    await q.execute(sql`
      UPDATE "Pass" SET "cancelledAt" = now(), "updatedAt" = now()
      WHERE "runId" = ${runId}::uuid AND "doneAt" IS NULL AND "cancelledAt" IS NULL
      ${mode === "ended" ? sql`AND name = ${RUN_EXECUTE_PASS}` : sql``}`);
    await requestHostedTurnRetirement(tx, true);
    if (hasRunActorBinding()) {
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
    }
  });
}

/** Arm the existing pass in the transaction that changes the Run. */
export async function requestHostedTurnRetirement(
  db: Database,
  memberRequested = false,
) {
  const { hostedTurnRetirementPass } =
    await import("~/server/workflows/runs/hosted-turn-retirement-pass");
  const { startPass } = await import("~/server/kernel/api");
  await startPass(db, hostedTurnRetirementPass, { memberRequested });
}

/** Retire execution Passes for ended Runs and idle associations for a completed Pass. */
export async function retireEndedRunPasses(db: Database) {
  await repositoryQueries(db).execute(sql`
    WITH idle AS (
      SELECT a.id AS "askId", r.id AS "runId"
      FROM "Ask" a JOIN "Run" r ON ${owner}
      JOIN "Pass" p ON p.name = ${RUN_EXECUTE_PASS} AND p.key = r.id::text
      WHERE ${openTurn} AND a.state = ${askState.enum.queued}
        AND NOT coalesce(a."claimDeadline" > now(), false)
        AND p."doneAt" IS NOT NULL AND ${sameGeneration}
        AND EXISTS (SELECT FROM "AskScope" s WHERE s."askId" = a.id
          AND s."runId" = r.id AND s."cancelledAt" IS NULL
          AND s."scopeKind" = ${"pass"} AND s."scopeKey" = p.name || ':' || p.key)
      ORDER BY a.id LIMIT ${passPageLimit(100)} FOR UPDATE OF a, p SKIP LOCKED
    ), waiters AS (
      UPDATE "AskScope" s SET "cancelledAt" = now()
      FROM idle WHERE s."askId" = idle."askId" AND s."runId" = idle."runId"
        AND s."cancelledAt" IS NULL
    )
    UPDATE "Pass" p SET "cancelledAt" = now(), "updatedAt" = now()
    FROM "Run" r WHERE p."runId" = r.id AND p.name = ${RUN_EXECUTE_PASS}
      AND p."doneAt" IS NULL AND p."cancelledAt" IS NULL AND ${ended}
      AND NOT coalesce(p."claimDeadline" > now(), false)`);
}
