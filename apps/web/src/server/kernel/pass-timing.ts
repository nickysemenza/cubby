import { runCause, runTrigger } from "@cubby/schemas/run-fields";
import { sql, type SQL } from "drizzle-orm";

import { sqlEnumConstant } from "~/server/db/sql-enum";
import { firstStartAtSql } from "~/server/kernel/quiet-hours";

/**
 * A Pass waiting `in_flight` on its Asks pages at most this often: an Answer
 * brings it forward no sooner than this long after its last page, so Answers
 * that settle together share one page.
 */
export const PASS_ANSWER_WAKE_FLOOR_MS = 5_000;

/** Attempt `n`'s backoff: 30 s doubling to an hour. */
const BACKOFF_BASE_MS = 30_000;
export const BACKOFF_MAX_MS = 60 * 60_000;
export const backoffMs = (attempts: number): number =>
  Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * 2 ** Math.max(0, attempts - 1));

/** The same backoff for an attempt number computed in the database. */
export const backoffInterval = (attempts: SQL): SQL =>
  sql`make_interval(secs => least(${BACKOFF_MAX_MS / 1000},
    ${BACKOFF_BASE_MS / 1000} * power(2::double precision,
      least(${Math.ceil(Math.log2(BACKOFF_MAX_MS / BACKOFF_BASE_MS))}, greatest(0, (${attempts}) - 1)))))`;

const memberCause = sqlEnumConstant(runCause, "member_request");
const foregroundTrigger = sqlEnumConstant(runTrigger, "foreground");
const manualTrigger = sqlEnumConstant(runTrigger, "manual");

/** includes-deleted: the origin keeps its admission class after deletion or retirement. */
export const memberRunIdSql = (id: SQL): SQL => sql`EXISTS (
  SELECT 1 FROM "Run" r WHERE r.id = ${id}
    AND (r.cause = ${memberCause} OR r.trigger IN (${manualTrigger}, ${foregroundTrigger}))
)`;

/** Progress key marking a member-promoted Run. */
export const PASS_MEMBER_KEY = "memberRequestedAt";

/** A no-cost refusal retains the previous delay in its timestamps. Jitter avoids simultaneous rechecks. */
export function contentionBackoff(table: SQL): SQL {
  return sql`make_interval(secs => least(3600, greatest(15,
    2 * extract(epoch FROM (${table}."availableAt" - ${table}."updatedAt")))) * (0.8 + random() * 0.4))`;
}

/**
 * When a claim first becomes available: its `availableAt`, or for a held
 * claim the later of that and the claim deadline. A held row without a
 * deadline never frees, so it has no time.
 */
export const freeAt = (t: SQL): SQL =>
  sql`CASE WHEN ${t}."claimToken" IS NULL THEN ${t}."availableAt"
    WHEN ${t}."claimDeadline" IS NOT NULL THEN greatest(${t}."availableAt", ${t}."claimDeadline") END`;

/** includes-deleted: a promoted Run keeps its admission class after deletion or retirement. */
const runWaiterImmediateSql = (waiter: SQL): SQL =>
  sql`(${memberRunIdSql(sql`${waiter}."runId"`)} OR EXISTS (
    SELECT 1 FROM "Run" promoted WHERE promoted.id = ${waiter}."runId"
      AND (promoted.progress->>${PASS_MEMBER_KEY}) IS NOT NULL))`;

/**
 * SQL true when a runner Ask is routine work: every live waiter is an
 * automatic Run that no member promoted. An Ask a record's scope waits
 * on, or a member's Run, stays immediate.
 */
export const askRoutineSql = (
  a: SQL,
): SQL => sql`(${a}."admittedAt" IS NULL AND NOT EXISTS (
  SELECT 1 FROM "AskScope" s WHERE s."askId" = ${a}.id AND s."cancelledAt" IS NULL
    AND (s."runId" IS NULL OR ${runWaiterImmediateSql(sql`s`)})))`;

export const coalesceAskAvailability = (a: SQL): SQL =>
  sql`coalesce(${freeAt(a)}, ${a}."availableAt")`;

export const askEligibleAt = (a: SQL): SQL =>
  firstStartAtSql(coalesceAskAvailability(a), askRoutineSql(a));
