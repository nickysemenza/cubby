import { PREPARED_IMPORT_SCOPE } from "@cubby/schemas/kernel/background-work";
import { askState } from "@cubby/schemas/kernel/machinery";
import { sql, type SQL } from "drizzle-orm";

import { textArrayParam } from "~/server/db/helpers/array-param";
import { notDeleted } from "~/server/db/helpers/predicates";
import {
  repositoryTransactionOn,
  type RepositoryQueryInput,
} from "~/server/db/repository-access.boundary";
import { RUN_EXECUTE_PASS } from "~/server/domains/run/repo/run-execution";
import { withdrawUnknownAsks } from "~/server/kernel/ask-retry-publication";

/** Hosted calls a Run still owes: not answered, not cancelled. */
const runHostedAsksSql = (a: SQL): SQL =>
  sql`${a}.hosted AND ${a}."cancelledAt" IS NULL AND ${a}.state <> ${askState.enum.answered}`;

/**
 * A finished Run (completed, failed or stopped for review) owes no more
 * execution: its hosted calls and its execution Passes are cancelled. It keeps
 * every other Pass, such as its Run summary, and shared scope Asks. A retry,
 * resume or paid run-now relaunches the execution Pass at a fresh dispatch
 * generation, whose hosted calls are new Asks. Scoped to one Run, it cancels
 * live claims too, which stop at their next renewal or fence. Unscoped, it
 * retires finished Runs' idle work. A completed execution Pass only retires
 * its queued turn's Run and Pass waiters. The same request can attach again in that
 * dispatch generation. Returns how many rows it retired.
 */
export async function retireFinishedRunWork(
  db: RepositoryQueryInput,
  runId?: string,
): Promise<number> {
  const live = (t: SQL) =>
    runId ? sql`false` : sql`coalesce(${t}."claimDeadline" > now(), false)`;
  return repositoryTransactionOn(db, async (tx) => {
    const result = await tx.execute<{
      retired: number;
      withdrawn: string[];
    }>(sql`
    WITH candidates AS (
      SELECT s."runId" AS id FROM "AskScope" s JOIN "Ask" a ON a.id = s."askId"
      WHERE ${runHostedAsksSql(sql`a`)} AND s."runId" IS NOT NULL
        ${runId ? sql`AND s."runId" = ${runId}::uuid` : sql``}
      UNION
      SELECT p."runId" FROM "Pass" p
      WHERE p.name = ${RUN_EXECUTE_PASS} AND p."doneAt" IS NULL
        AND p."cancelledAt" IS NULL AND p."runId" IS NOT NULL
        ${runId ? sql`AND p."runId" = ${runId}::uuid` : sql``}
      UNION
      SELECT "scopeKey"::uuid FROM "ScopeState" state WHERE state."scopeKind" = ${PREPARED_IMPORT_SCOPE}
        AND state.rules = 'work-publication' ${runId ? sql`AND state."scopeKey" = ${runId}` : sql``}
    ), finished AS MATERIALIZED (
      -- includes-deleted: a deleted Run owes no execution either.
      SELECT r.id FROM "Run" r JOIN candidates c ON c.id = r.id
      WHERE r.status = ANY(${textArrayParam(FINISHED_RUN_STATUSES)})
      FOR SHARE OF r SKIP LOCKED
    ), idle_pass_waiters AS MATERIALIZED (
      SELECT s."askId", s."runId"
      FROM "Ask" a JOIN "AskScope" s ON s."askId" = a.id
      JOIN "Pass" p ON p."runId" = s."runId"
      JOIN "Run" r ON r.id = s."runId"
      WHERE ${runHostedAsksSql(sql`a`)} AND a.state = ${askState.enum.queued}
        AND NOT coalesce(a."claimDeadline" > now(), false) AND s."cancelledAt" IS NULL
        AND s."scopeKind" = ${"pass"} AND s."scopeKey" = p.name || ':' || p.key
        AND p.name = ${RUN_EXECUTE_PASS} AND p.key = r.id::text AND p."doneAt" IS NOT NULL
        AND ${notDeleted("r")} AND a.input->'input'->>'generation' = r."dispatchEventId"::text
        AND NOT EXISTS (SELECT 1 FROM finished f WHERE f.id = r.id)
        ${runId ? sql`AND r.id = ${runId}::uuid` : sql``}
      ORDER BY a.id FOR UPDATE OF a, p SKIP LOCKED
    ), waiters AS (
      UPDATE "AskScope" s SET "cancelledAt" = now()
      FROM idle_pass_waiters i WHERE s."askId" = i."askId"
        AND s."runId" = i."runId" AND s."cancelledAt" IS NULL
      RETURNING 1
    ), asks AS (
      UPDATE "Ask" a SET "cancelledAt" = now(), "updatedAt" = now()
      WHERE ${runHostedAsksSql(sql`a`)} AND NOT ${live(sql`a`)}
        AND EXISTS (SELECT 1 FROM "AskScope" s JOIN finished f ON f.id = s."runId" WHERE s."askId" = a.id)
      RETURNING a.id, a.state
    ), passes AS (
      UPDATE "Pass" p SET "cancelledAt" = now(), "updatedAt" = now()
      FROM finished f
      WHERE p."runId" = f.id AND p.name = ${RUN_EXECUTE_PASS}
        AND p."doneAt" IS NULL AND p."cancelledAt" IS NULL AND NOT ${live(sql`p`)}
      RETURNING 1
    )
    , projections AS (
      DELETE FROM "ScopeState" state USING finished f
      WHERE state."scopeKind" = ${PREPARED_IMPORT_SCOPE} AND state."scopeKey"=f.id::text
        AND state.rules='work-publication'
    )
    SELECT ((SELECT count(*) FROM asks) + (SELECT count(*) FROM passes) + (SELECT count(*) FROM waiters))::int AS retired,
      ARRAY(SELECT id::text FROM asks WHERE state = ${askState.enum.unknown}) AS withdrawn`);
    await withdrawUnknownAsks(tx, result.rows[0]?.withdrawn ?? [], true);
    return result.rows[0]?.retired ?? 0;
  });
}

const FINISHED_RUN_STATUSES = ["completed", "failed", "needs_review"] as const;

/** Stop a paused Run's Passes and hosted calls without cancelling shared scope Asks. */
export async function cancelRunWork(
  db: RepositoryQueryInput,
  runId: string,
): Promise<void> {
  await repositoryTransactionOn(db, async (tx) => {
    const { rows } = await tx.execute<{ id: string }>(sql`WITH stopped AS (
      UPDATE "Ask" a SET "cancelledAt" = coalesce(a."cancelledAt", now()), "updatedAt" = now()
      WHERE a.hosted AND a.state <> ${askState.enum.answered} AND EXISTS (
        SELECT 1 FROM "AskScope" s WHERE s."askId" = a.id AND s."runId" = ${runId}::uuid)
      RETURNING id, state
    ), passes AS (
      UPDATE "Pass" SET "cancelledAt" = coalesce("cancelledAt", now()), "updatedAt" = now()
      WHERE "runId" = ${runId}::uuid AND "doneAt" IS NULL
    ), projection AS (
      DELETE FROM "ScopeState" WHERE "scopeKind" = ${PREPARED_IMPORT_SCOPE} AND "scopeKey" = ${runId}
        AND rules = 'work-publication'
    )
    SELECT id FROM stopped WHERE state = ${askState.enum.unknown}`);
    await withdrawUnknownAsks(
      tx,
      rows.map(({ id }) => id),
      true,
    );
  });
}
