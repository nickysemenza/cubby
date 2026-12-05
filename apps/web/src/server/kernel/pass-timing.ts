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

/** A Pass spends an attempt after this many consecutive transient failures. */
export const PASS_TRANSIENT_FAILURES_PER_ATTEMPT = 5;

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

/** Retained coordinator Passes hold this fence while the previous Worker can run. */
export const PASS_DEPLOY_FENCE = "migration.coordinator-pass";

/** Recover the final lapse at expiry; a replacement claim owes normal backoff. */
export const passRecoveryAt = (p: SQL): SQL =>
  sql`${p}."claimDeadline" + CASE WHEN ${p}.attempts + 1 >= ${p}."maxAttempts"
    OR ${p}."claimPartition" = ${PASS_DEPLOY_FENCE}
    THEN interval '0 seconds'
    ELSE ${backoffInterval(sql`${p}.attempts + 1`)} END`;

export const passFreeAt = (p: SQL): SQL =>
  sql`nullif(CASE WHEN ${p}."claimToken" IS NULL THEN ${p}."availableAt"
    WHEN ${p}."claimDeadline" IS NOT NULL THEN greatest(${p}."availableAt", ${passRecoveryAt(p)}) END, 'infinity'::timestamp)`;

const memberCause = sqlEnumConstant(runCause, "member_request");
const foregroundTrigger = sqlEnumConstant(runTrigger, "foreground");
const manualTrigger = sqlEnumConstant(runTrigger, "manual");

/** includes-deleted: the origin keeps its admission class after deletion or retirement. */
export const memberRunIdSql = (id: SQL): SQL => sql`EXISTS (
  SELECT 1 FROM "Run" r WHERE r.id = ${id}
    AND (r.cause = ${memberCause} OR r.trigger IN (${manualTrigger}, ${foregroundTrigger}))
)`;

export const memberRunForPassSql = (p: SQL) =>
  memberRunIdSql(sql`${p}."runId"`);

/**
 * The kernel's cursor key marking a Pass row a member promoted (a Work retry,
 * an explicit rebuild or start): routine declarations then run it
 * immediately. The page never sees it; settlement keeps it through the
 * member's cycle and drops it when the page completes, restarts or schedules
 * its next recheck.
 */
export const PASS_MEMBER_KEY = "memberRequestedAt";

/**
 * Cursor key stamped when a stalled Pass releases its overnight admission
 * during quiet hours (ADR 0030). Treats even a member-started Run's Pass as
 * routine until 07:00 Pacific (or until a member explicitly restarts it).
 */
export const PASS_DAYLIGHT_KEY = "yieldedToDaylight";

/** `cursor` with the member promotion added and any daylight yield cleared. */
export const promotedPassCursorSql = (cursor: SQL): SQL =>
  sql`CASE WHEN ${cursor} IS NULL OR ${cursor} = 'null'::jsonb OR jsonb_typeof(${cursor}) = 'object'
    THEN (coalesce(nullif(${cursor}, 'null'::jsonb), '{}'::jsonb) - ${PASS_DAYLIGHT_KEY})
      || jsonb_build_object(${PASS_MEMBER_KEY}::text, now()::timestamp)
    ELSE ${cursor} END`;

/** `cursor` with member promotion removed and daylight yield stamped. */
export const daylightYieldedPassCursorSql = (cursor: SQL): SQL =>
  sql`CASE WHEN ${cursor} IS NULL OR ${cursor} = 'null'::jsonb OR jsonb_typeof(${cursor}) = 'object'
    THEN (coalesce(nullif(${cursor}, 'null'::jsonb), '{}'::jsonb) - ${PASS_MEMBER_KEY})
      || jsonb_build_object(${PASS_DAYLIGHT_KEY}::text, now()::timestamp)
    ELSE ${cursor} END`;

export const passUnpromotedSql = (p: SQL): SQL =>
  sql`NOT coalesce(${p}.cursor ? ${PASS_MEMBER_KEY}, false)`;

const passYieldedToDaylightSql = (p: SQL): SQL =>
  sql`coalesce(${p}.cursor ? ${PASS_DAYLIGHT_KEY}, false)`;

export const runOwnedPassRoutineSql = (p: SQL): SQL =>
  sql`(NOT ${memberRunForPassSql(p)} AND ${passUnpromotedSql(p)})`;

/** A no-cost refusal retains the previous delay in its timestamps. Jitter avoids simultaneous rechecks. */
export function contentionBackoff(table: SQL): SQL {
  return sql`make_interval(secs => least(3600, greatest(15,
    2 * extract(epoch FROM (${table}."availableAt" - ${table}."updatedAt")))) * (0.8 + random() * 0.4))`;
}

export const passRoutineSql = (p: SQL): SQL =>
  sql`(${p}."admittedAt" IS NULL AND (${runOwnedPassRoutineSql(p)} OR ${passYieldedToDaylightSql(p)}))`;
export const passEligibleAt = (p: SQL): SQL =>
  firstStartAtSql(passFreeAt(p), passRoutineSql(p));

/**
 * When a claim first becomes available: its `availableAt`, or for a held
 * claim the later of that and the claim deadline. A held row without a
 * deadline never frees, so it has no time.
 */
export const freeAt = (t: SQL): SQL =>
  sql`CASE WHEN ${t}."claimToken" IS NULL THEN ${t}."availableAt"
    WHEN ${t}."claimDeadline" IS NOT NULL THEN greatest(${t}."availableAt", ${t}."claimDeadline") END`;

const runWaiterImmediateSql = (waiter: SQL): SQL =>
  sql`(${memberRunForPassSql(waiter)} OR EXISTS (
    SELECT 1 FROM "Pass" promoted WHERE promoted."runId" = ${waiter}."runId"
      AND (promoted."admittedAt" IS NOT NULL OR NOT ${passUnpromotedSql(sql`promoted`)})))`;

/**
 * SQL true when a runner Ask is routine work: every live waiter is an
 * automatic Run whose Pass no member promoted. An Ask a record's scope waits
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
