/**
 * The one claim module for the kernel's three work forms (ADR 0029 section
 * 7): a dirty scope, an Ask, a Pass. A claim is a token with a deadline; it
 * renews, counts attempts, backs off through `availableAt`, waits with a
 * cause, honours cancellation, and is classified by the single failure
 * classifier. A claim past its deadline cannot publish: every publishing
 * write checks the token and a live deadline under a row lock.
 */
import type { ExecutionWaitReason } from "@cubby/schemas/execution";
import {
  kernelLane,
  type KernelWaitCause,
} from "@cubby/schemas/kernel/machinery";
import {
  kernelWaitCause,
  MACHINERY_RAW_ERROR_BYTES,
} from "@cubby/schemas/kernel/machinery";
import { kernelStage } from "@cubby/schemas/kernel/stage";
import type { WorkClass } from "@cubby/schemas/run-fields";
import { sql, type SQL } from "drizzle-orm";
import { z } from "zod";

import { describeErrorCauses } from "~/lib/error-diagnostics";
import type { UnparsedError } from "~/lib/error-utils";
import type { Database } from "~/server/db/database";
import { textArrayParam } from "~/server/db/helpers/array-param";
import { cubbyDriftCheckWhere } from "~/server/db/kernel-schema";
import {
  repositoryQueries,
  repositoryTransactionDatabase,
  type RepositoryQueryClient,
} from "~/server/db/repository-access.boundary";
import { databaseWriteFailure } from "~/server/errors/db-errors";
import {
  askRecoveryPolicies,
  askFeatureIn,
  askRunOwnerMode,
  hasEligibleAskRun,
  type AskRecoveryPolicies,
  type AskRunOwner,
  settledWithoutAnswerSql,
  terminalAskRecovery,
  terminalAskRecoveryAt,
} from "~/server/kernel/ask-rejection";
import {
  classifyWorkFailure,
  databaseBudgetExpired,
  type WorkFailure,
} from "~/server/kernel/failure";
import { contentionBackoff } from "~/server/kernel/pass-timing";
import {
  PASS_TRANSIENT_FAILURES_PER_ATTEMPT,
  backoffInterval,
  BACKOFF_MAX_MS,
  backoffMs,
  askEligibleAt,
  askRoutineSql,
  coalesceAskAvailability,
  daylightYieldedPassCursorSql,
  freeAt,
  memberRunForPassSql,
  PASS_DEPLOY_FENCE,
  PASS_MEMBER_KEY,
  passFreeAt,
  passEligibleAt,
  passRoutineSql,
  passRecoveryAt,
} from "~/server/kernel/pass-timing";
import {
  drainAdmitsOvernight,
  firstStartAtSql,
  stallsForDaylight,
  workAdmissionQuietHoursEnd,
} from "~/server/kernel/quiet-hours";
import { isoInstant, int8, decodeRows } from "~/server/kernel/sql-scalars";
import { isoText } from "~/server/kernel/sql-time";
import {
  WorkRetainedOriginalPendingError,
  WorkSupersededError,
} from "~/server/kernel/work-errors";
import {
  syncWorkItemsForScopes,
  workItemConsumers,
} from "~/server/kernel/work-item-projection";

import { inExplicitDrain, touchDrainWork, touchedDrainWork } from "./context";
import type { AskKind, ClaimLimit, Pass, Reconciler } from "./define";
import type { KernelRegistry } from "./registry";
import { ASK, UNREGISTERED_ASK_KIND } from "./vocab";
import { wakeAfterCommit, wakeClaimRecovery } from "./wake";

export {
  askEligibleAt,
  askRoutineSql,
  freeAt,
} from "~/server/kernel/pass-timing";

type Q = Pick<RepositoryQueryClient, "execute">;

export const CLAIM_LEASE_MS = 90_000;
export const RUNNER_ASK_EXECUTOR = "kernel";

/** Renew a complete compute batch in one statement; an expired token is never revived. */
export async function renewScopeClaims(
  q: Pick<RepositoryQueryClient, "execute">,
  scopes: readonly ClaimedScope[],
): Promise<void> {
  if (!scopes.length) return;
  await q.execute(sql`
    UPDATE "ScopeDirty" d SET "claimDeadline" = now() + ${leaseInterval(CLAIM_LEASE_MS)}
    FROM jsonb_to_recordset(${JSON.stringify(scopes.map(({ kind, key, token }) => ({ kind, key, token })))}::jsonb)
      AS r(kind text, key text, token uuid)
    WHERE d."scopeKind" = r.kind AND d."scopeKey" = r.key AND d."claimToken" = r.token
      AND d."claimDeadline" > now()`);
}
/** The `lastError` prefix of a dirty scope no reconciler in its Worker could run. */
export const UNREGISTERED_RECONCILER = "Unregistered reconciler: ";
/** Non-transient failures before a dirty scope switches to hourly retries. */
export const MAX_SCOPE_ATTEMPTS = 5;
const UNREGISTERED_CHECK_MS = 10 * 60_000;
const lastUnregisteredCheck = new WeakMap<KernelRegistry, number>();
/** Consecutive `seq`/`rev` conflicts before a scope runs locked. */
export const LOCKED_RUN_AFTER_CONFLICTS = 3;

/** A claim lapsed or was cancelled; its holder must not publish. */
export class ClaimLapsedError extends WorkSupersededError {
  override name = "ClaimLapsedError";
}

export type ClaimTarget =
  | { table: "ScopeDirty"; kind: string; key: string }
  | { table: "Ask"; id: string }
  | { table: "Pass"; name: string; key: string };

const identity = (target: ClaimTarget): SQL => {
  switch (target.table) {
    case "ScopeDirty":
      return sql`"scopeKind" = ${target.kind} AND "scopeKey" = ${target.key}`;
    case "Ask":
      return sql`id = ${target.id}::uuid`;
    case "Pass":
      return sql`name = ${target.name} AND key = ${target.key}`;
  }
};
const tableOf = (target: ClaimTarget) => sql.raw(`"${target.table}"`);
const cancellable = (target: ClaimTarget) => target.table !== "ScopeDirty";
const leaseInterval = (ms: number) => sql`make_interval(secs => ${ms / 1000})`;

/** Passes that opt in and dirty scopes share the same bounded revival. */
function exhaustionRetry(limit: SQL) {
  return {
    attempts: (next: SQL) => sql`least(${next}, ${limit} + 1)`,
    at: (attempts: SQL, fallback: SQL) =>
      sql`CASE WHEN ${attempts} >= ${limit} THEN now() + ${leaseInterval(BACKOFF_MAX_MS)}
        ELSE ${fallback} END`,
  };
}

const scopeRetry = exhaustionRetry(sql`${MAX_SCOPE_ATTEMPTS}`);
const passRetry = exhaustionRetry(sql`"maxAttempts"`);

/** Preserve the first exhaustion separately from a failed revival. */
export const exhaustionWaitCause = (d: SQL, max: SQL, revives: SQL): SQL =>
  sql`CASE WHEN ${revives} AND ${d}.attempts >= ${max} AND ${d}."waitCause" IS NULL AND isfinite(${d}."availableAt")
    THEN CASE WHEN ${d}.attempts > ${max} THEN ${"attempt_limit_retrying"} ELSE 'pass_retry' END
    ELSE ${d}."waitCause" END`;

const WAIT_CAUSE = {
  provider_capacity: "provider_capacity",
  ai_funding_window: "funding",
  device: "device",
  rate_limit: "rate_limit",
} satisfies Record<ExecutionWaitReason, KernelWaitCause>;

function gateContention(error: UnparsedError) {
  const cause = databaseWriteFailure(error)?.failureClass;
  return (
    cause === "QueuedHouseholdGateBusyError" ||
    cause === "HouseholdWriteBusyError" ||
    cause === "55P03"
  );
}

/** Store driver causes before large wrappers can consume the 16 KB raw-error cap. */
export function rawError(error: UnparsedError): string {
  const details = describeErrorCauses(error);
  const writeFailure = databaseWriteFailure(error);
  const text = JSON.stringify({
    ...(writeFailure && { writeFailure }),
    ...details,
    causes: [...details.causes].reverse(),
  });
  const bytes = new TextEncoder().encode(text);
  return bytes.byteLength <= MACHINERY_RAW_ERROR_BYTES
    ? text
    : new TextDecoder().decode(bytes.slice(0, MACHINERY_RAW_ERROR_BYTES));
}

/** Extend a live claim; false once it lapsed, moved or was cancelled. */
export async function renewClaim(
  q: Q,
  target: ClaimTarget,
  token: string,
  leaseMs = CLAIM_LEASE_MS,
): Promise<boolean> {
  const result = await q.execute<{ deadline: string }>(sql`
    UPDATE ${tableOf(target)} SET "claimDeadline" = now() + ${leaseInterval(leaseMs)}
    WHERE ${identity(target)} AND "claimToken" = ${token}::uuid
      AND "claimDeadline" > now()
      ${cancellable(target) ? sql`AND "cancelledAt" IS NULL` : sql``}
    RETURNING ${isoText(sql`"claimDeadline"`)} AS deadline`);
  const row = result.rows[0];
  return !!row;
}

/**
 * Lock the claimed row and refuse a lapsed, moved or cancelled claim. Call it
 * inside the publishing transaction before any write.
 */
export async function fenceClaim(
  q: Q,
  target: ClaimTarget,
  token: string,
): Promise<void> {
  // Wall-clock time, not the transaction's start: a publication that waited
  // for the write gate past its deadline must not pass.
  const result = await q.execute<{ live: boolean }>(sql`
    SELECT ("claimToken" = ${token}::uuid AND "claimDeadline" > clock_timestamp()
      ${cancellable(target) ? sql`AND "cancelledAt" IS NULL` : sql``}) AS live
    FROM ${tableOf(target)} WHERE ${identity(target)} FOR UPDATE`);
  if (!result.rows[0]?.live) throw new ClaimLapsedError();
}

export async function releaseClaim(
  q: Q,
  target: ClaimTarget,
  token: string,
): Promise<void> {
  await q.execute(sql`
    UPDATE ${tableOf(target)} SET "claimToken" = NULL, "claimDeadline" = NULL
    WHERE ${identity(target)} AND "claimToken" = ${token}::uuid`);
}

/** Request cancellation; a live holder sees it on its next renewal or fence. */
export async function cancelClaimable(
  q: Q,
  target: Extract<ClaimTarget, { table: "Ask" | "Pass" }>,
): Promise<void> {
  await q.execute(sql`
    UPDATE ${tableOf(target)} SET "cancelledAt" = coalesce("cancelledAt", now())
    WHERE ${identity(target)}`);
}

/**
 * Settle a failed claim through the single classifier. Waits spend no
 * attempt and lost claims settle nothing. Transient Pass failures spend one
 * attempt per group of consecutive failures. Other transient claims back off
 * without spending an attempt. Pass admission charges an expired token under
 * the row lock even when the old holder never reached settlement.
 */
export async function settleFailure(
  q: Q,
  target: ClaimTarget,
  token: string,
  attempts: number,
  error: UnparsedError,
  wakeVersion?: number,
  canShrink = false,
  retryExhausted = false,
): Promise<WorkFailure> {
  const failure = classifyWorkFailure(error);
  const raw = rawError(error);
  const owned = sql`${identity(target)} AND "claimToken" = ${token}::uuid
    ${target.table !== "Ask" ? sql`AND "claimDeadline" > now()` : sql``}
    ${target.table === "Pass" ? sql`AND "cancelledAt" IS NULL` : sql``}`;
  const cappedPassRetry = retryExhausted && target.table === "Pass";
  const retry =
    target.table === "ScopeDirty"
      ? scopeRetry
      : cappedPassRetry
        ? passRetry
        : null;
  const retrying = sql`${cappedPassRetry} AND attempts >= "maxAttempts"`;
  const retryAt = (nextAttempts: SQL, fallback: SQL) =>
    retry?.at(nextAttempts, fallback) ?? fallback;
  const settle = async (statement: SQL): Promise<WorkFailure> => {
    const fenced = target.table === "ScopeDirty";
    const { rows } = await q.execute<{ settled: number }>(
      fenced ? sql`${statement} RETURNING 1 AS settled` : statement,
    );
    return fenced && !rows.length ? { kind: "interrupted" } : failure;
  };
  switch (failure.kind) {
    case "interrupted":
      return failure;
    case "paused":
    case "deferred": {
      const until =
        failure.kind === "deferred"
          ? failure.until
          : new Date(Date.now() + backoffMs(1));
      // Retention owns this probe's wake. Infinity and the Ask's declaration
      // identify it without adding a persisted wait cause.
      const retainedOriginal =
        target.table === "Ask" &&
        error instanceof WorkRetainedOriginalPendingError;
      const cause = retainedOriginal
        ? null
        : failure.kind === "deferred"
          ? (failure.probe ?? WAIT_CAUSE[failure.reason])
          : "provider_capacity";
      const next =
        retainedOriginal || (failure.kind === "deferred" && failure.probe)
          ? "infinity"
          : until.toISOString();
      const released =
        (cause === "funding" || cause === null) &&
        wakeVersion !== undefined &&
        target.table !== "ScopeDirty"
          ? sql`"wakeVersion" <> ${wakeVersion}`
          : sql`false`;
      const morning =
        target.table === "Pass" && stallsForDaylight(cause)
          ? workAdmissionQuietHoursEnd()
          : null;
      const daylightFloor =
        morning && next !== "infinity"
          ? sql`${morning.toISOString()}::timestamp`
          : sql`'-infinity'::timestamp`;
      return settle(sql`
        UPDATE ${tableOf(target)} SET "claimToken" = NULL, "claimDeadline" = NULL,
          "availableAt" = CASE WHEN ${released} THEN now() ELSE greatest(${next}::timestamp,
            ${daylightFloor},
            ${target.table === "ScopeDirty" ? scopeRetry.at(sql`attempts`, sql`'-infinity'::timestamp`) : sql`'-infinity'::timestamp`},
            ${cause === "provider_capacity" ? sql`now() + ${contentionBackoff(tableOf(target))}` : sql`'-infinity'::timestamp`}) END,
          ${
            morning
              ? sql`"admittedAt" = CASE WHEN ${released} THEN "admittedAt" ELSE NULL END,
                cursor = CASE WHEN ${released} THEN cursor ELSE ${daylightYieldedPassCursorSql(sql`cursor`)} END,`
              : sql``
          }
          "waitCause" = CASE WHEN ${released} THEN NULL ELSE ${cause} END,
          "lastError" = ${raw}, "updatedAt" = now()
        WHERE ${owned}`);
    }
    case "transient": {
      const contention = gateContention(error);
      if (target.table === "Pass") {
        if (contention) {
          const morning = workAdmissionQuietHoursEnd();
          const retryTarget = retryAt(
            sql`attempts`,
            sql`now() + ${contentionBackoff(sql`"Pass"`)}`,
          );
          await q.execute(sql`
            UPDATE "Pass" SET "claimToken" = NULL, "claimDeadline" = NULL,
              attempts = CASE WHEN ${retrying} THEN "maxAttempts" + 1 ELSE attempts END,
              "availableAt" = ${morning ? sql`greatest(${retryTarget}, ${morning.toISOString()}::timestamp)` : retryTarget},
              ${morning ? sql`"admittedAt" = NULL, cursor = ${daylightYieldedPassCursorSql(sql`cursor`)},` : sql``}
              "updatedAt" = now(),
              "waitCause" = ${kernelWaitCause.enum.gate_contention}, "lastError" = NULL
            WHERE ${owned}`);
          return failure;
        }
        const streak = sql`("transientFailures" + 1)`;
        const chargesAttempt = !canShrink || !databaseBudgetExpired(error);
        const nextAttempts = sql`CASE WHEN ${retrying} THEN "maxAttempts" + 1
          ELSE attempts + (${chargesAttempt} AND ${streak} % ${PASS_TRANSIENT_FAILURES_PER_ATTEMPT} = 0)::int END`;
        await q.execute(sql`
          UPDATE "Pass" SET "claimToken" = NULL, "claimDeadline" = NULL,
            "transientFailures" = ${streak},
            attempts = ${nextAttempts},
            "availableAt" = ${retryAt(nextAttempts, sql`now() + ${backoffInterval(sql`greatest(attempts, ${streak})`)}`)},
            "waitCause" = NULL, "lastError" = ${raw}
          WHERE ${owned}`);
        return failure;
      }
      const next =
        target.table === "ScopeDirty"
          ? scopeRetry.attempts(
              sql`attempts + (attempts >= ${MAX_SCOPE_ATTEMPTS})::int`,
            )
          : sql`attempts`;
      return settle(sql`
        UPDATE ${tableOf(target)} SET "claimToken" = NULL, "claimDeadline" = NULL,
          attempts = ${next},
          "availableAt" = ${retryAt(next, sql`now() + ${leaseInterval(backoffMs(attempts + 1))}`)},
          "waitCause" = ${contention ? kernelWaitCause.enum.gate_contention : null}, "lastError" = ${contention ? null : raw}
        WHERE ${owned}`);
    }
    case "isolated":
    case "failed":
      return settle(sql`
        UPDATE ${tableOf(target)} SET "claimToken" = NULL, "claimDeadline" = NULL,
          attempts = ${retry?.attempts(sql`attempts + 1`) ?? sql`attempts + 1`},
          ${target.table === "Pass" ? sql`"transientFailures" = 0,` : sql``}
          "availableAt" = ${retryAt(sql`attempts + 1`, sql`now() + ${leaseInterval(backoffMs(attempts + 1))}`)},
          "waitCause" = NULL, "lastError" = ${raw}
        WHERE ${owned}`);
  }
}

/** Release a transient batch and record its error only for claims we still own. */
export async function settleTransientScopes(
  q: Q,
  scopes: readonly ClaimedScope[],
  version: number,
  rules: string,
  cause: UnparsedError,
): Promise<void> {
  const error = rawError(cause);
  const contention = gateContention(cause);
  const packed = scopes.map(({ kind, key, token, attempts }) => ({
    kind,
    key,
    token,
    delay: backoffMs(attempts + 1) / 1000,
  }));
  const { rows: updated } = await q.execute<{ kind: string; key: string }>(sql`
    WITH wanted AS (
      SELECT * FROM jsonb_to_recordset(${JSON.stringify(packed)}::jsonb)
        AS claim(kind text, key text, token uuid, delay double precision)
    ), owned AS MATERIALIZED (
      SELECT wanted.*
      FROM wanted
      JOIN "ScopeDirty" dirty ON dirty."scopeKind" = wanted.kind AND dirty."scopeKey" = wanted.key
        AND dirty."claimToken" = wanted.token AND dirty."claimDeadline" > now()
      ORDER BY dirty."scopeKind", dirty."scopeKey" FOR UPDATE OF dirty
    ), settled AS (
      UPDATE "ScopeDirty" dirty
      SET "claimToken" = NULL, "claimDeadline" = NULL,
        attempts = ${scopeRetry.attempts(sql`dirty.attempts + (dirty.attempts >= ${MAX_SCOPE_ATTEMPTS})::int`)},
        "availableAt" = ${scopeRetry.at(sql`dirty.attempts`, sql`now() + make_interval(secs => owned.delay)`)},
        "waitCause" = ${contention ? kernelWaitCause.enum.gate_contention : null}, "lastError" = ${contention ? null : error}
      FROM owned
      WHERE dirty."scopeKind" = owned.kind AND dirty."scopeKey" = owned.key
        AND dirty."claimToken" = owned.token
      RETURNING dirty."scopeKind", dirty."scopeKey", dirty.attempts
    )
    INSERT INTO "ScopeState" ("scopeKind", "scopeKey", version, rules, stage, "errorClass", error)
    SELECT "scopeKind", "scopeKey", ${version}, ${rules},
      CASE WHEN attempts > ${MAX_SCOPE_ATTEMPTS} THEN ${kernelStage.enum.stuck} ELSE ${kernelStage.enum.waiting} END,
      'transient', ${error}
    FROM settled
    ON CONFLICT ("scopeKind", "scopeKey") DO UPDATE
    SET "errorClass" = excluded."errorClass", error = excluded.error,
      stage = CASE WHEN excluded.stage = ${kernelStage.enum.stuck} THEN excluded.stage ELSE "ScopeState".stage END
    RETURNING "scopeKind" AS kind, "scopeKey" AS key`);
  if (updated.length) await syncWorkItemsForScopes(q, updated);
}

export type ClaimedScope = {
  kind: string;
  key: string;
  seq: number;
  attempts: number;
  conflicts: number;
  dirtiedAt: Date;
  token: string;
  deadline: Date;
  routine?: boolean;
  reason?: string;
};

// A held claim without a deadline survives an old Worker's scheduling and
// dirty upserts. A Worker with the new question owner can take the handoff.
const questionHandoff = (d: SQL): SQL =>
  sql`(${d}."scopeKind" = 'emailState' OR
    (${d}."scopeKind" IN ('bankEvent', 'purchaseEvent') AND starts_with(${d}."scopeKey", 'work:')))
    AND ${d}."claimDeadline" IS NULL
    AND ${d}."claimToken" = 'ffffffff-ffff-4fff-bfff-ffffffffffff'::uuid`;

// A bank revision can leave an interim split until its settlement owner
// applies the same input. Publish the integrity verdict after that visit.
const allocationWaitsForSettlement = (d: SQL, included: SQL): SQL => sql`(
  ${d}."scopeKind" = 'bankEvent'
  AND starts_with(${d}."scopeKey", 'work:financialTransaction:')
  AND EXISTS (SELECT 1 FROM "ScopeDirty" settlement
    WHERE settlement."scopeKind" = 'purchaseEvent'
      AND settlement."scopeKey" = split_part(${d}."scopeKey", ':', 3)
      AND settlement.attempts < ${MAX_SCOPE_ATTEMPTS} AND settlement."availableAt" <= now()
      ${included})
)`;

/** Dirty rows a runner may claim now. */
const claimableScope = (d: SQL): SQL =>
  sql`${d}."availableAt" <= now()
    AND (${d}."claimToken" IS NULL OR ${d}."claimDeadline" <= now() OR (${questionHandoff(d)}))`;

const scopeRetryVisit = (d: SQL): SQL =>
  sql`(${d}.attempts >= ${MAX_SCOPE_ATTEMPTS} OR (${d}."lastError" IS NOT NULL AND ${d}."waitCause" IS NULL))`;

const scopeEligibleAt = (d: SQL): SQL =>
  firstStartAtSql(
    sql`CASE WHEN ${questionHandoff(d)} THEN ${d}."availableAt" ELSE ${freeAt(d)} END`,
    sql`${d}."admittedAt" IS NULL`,
  );

const firstStartAllowed = (automatic: SQL) =>
  workAdmissionQuietHoursEnd() ? sql`NOT (${automatic})` : sql`true`;

/**
 * Asks of these features the background runner claims once free: queued,
 * run by this Worker's producer (not hosted, no external executor), with
 * attempts left and a waiter that still wants the answer. An Ask nobody waits
 * on is its in-line caller's to retry.
 */
export const runnerAsk = (
  a: SQL,
  features: readonly string[],
  recovery: AskRecoveryPolicies,
): SQL =>
  sql`${a}.state = ${ASK.queued} AND NOT ${a}.hosted AND (${a}.executor IS NULL OR ${a}.executor = ${RUNNER_ASK_EXECUTOR} OR (${a}."claimToken" IS NOT NULL AND ${a}."claimDeadline" IS NULL)) AND ${a}."cancelledAt" IS NULL
    AND ${a}.attempts < ${a}."maxAttempts" AND ${a}.feature = ANY(${textArrayParam(features)})
    AND ${askHasLiveWaiter(a)} AND (NOT (${askFeatureIn(a, recovery.runOwned)}) OR ${hasEligibleAskRun(a, askRunOwnerMode(a, recovery))})
    AND NOT ${settledWithoutAnswerSql(a)}`;

/** A scope or Run still waits on the Ask: one link that is not cancelled. */
export const askHasLiveWaiter = (a: SQL): SQL =>
  sql`EXISTS (SELECT 1 FROM "AskScope" s WHERE s."askId" = ${a}.id AND s."cancelledAt" IS NULL)`;

export const passRetriesExhaustion = (p: SQL, passes: Iterable<Pass>): SQL =>
  sql`${p}.name = ANY(${textArrayParam([...passes].filter((pass) => pass.retryExhausted).map((pass) => pass.name))})`;

/** Unfinished Passes with attempts left or a declared automatic retry. */
const runnerPass = (p: SQL, passes: readonly Pass[]): SQL => {
  const withinDrain = inExplicitDrain();
  const eligible = withinDrain
    ? passes.filter((pass) => pass.separateFromDrain !== true)
    : passes;
  const allowed = eligible.map(({ name }) => name);
  const exclusions = withinDrain
    ? eligible.flatMap(({ name, separateFromDrain }) =>
        typeof separateFromDrain === "object"
          ? [
              sql`AND (${p}.name <> ${name} OR NOT coalesce(${p}.cursor ?| ${textArrayParam(separateFromDrain.cursorFlags)}, false))`,
            ]
          : [],
      )
    : [];
  return sql`${p}."doneAt" IS NULL AND ${p}."cancelledAt" IS NULL AND (${p}.attempts < ${p}."maxAttempts" OR ${passRetriesExhaustion(p, eligible)})
    AND ${p}.name = ANY(${textArrayParam(allowed)}) ${sql.join(exclusions, sql` `)}`;
};

/** The Ask kinds the background runner produces. */
export const runnerAskKinds = (registry: KernelRegistry): AskKind[] =>
  [...registry.asks.values()].filter(
    (kind) => (kind.produce || kind.executeClaim) && !kind.hosted,
  );

/** Scope kinds in claim order: money lane first, upstream kinds first. */
export const scopeClaimOrder = (registry: KernelRegistry): Reconciler[] =>
  [...registry.reconcilers.values()].sort(
    (a, b) =>
      kernelLane.options.indexOf(a.lane) - kernelLane.options.indexOf(b.lane) ||
      registry.rank(a.scope) - registry.rank(b.scope) ||
      (a.scope < b.scope ? -1 : 1),
  );

/**
 * Claim up to `limit` dirty scopes of one kind and class. Immediate work takes
 * precedence, then the first kind in `kinds`, then `availableAt` and `seq`. Each kind's head comes from
 * `ScopeDirty_claim_idx`; the queue is never read whole. The caller's order is
 * the whole scheduling preference: no kind waits on another's backlog.
 */
/** A lapsed lease is released with a NULL deadline: that row is reported, not claimed. */
const scopeClaimRow = z.object({
  scopeKind: z.string(),
  scopeKey: z.string(),
  seq: int8,
  attempts: z.number().int(),
  conflicts: z.number().int(),
  updatedAt: isoInstant,
  deadline: isoInstant.nullable(),
  reason: z.string(),
  routine: z.boolean(),
});

export async function claimScopeBatch(
  q: Q,
  kinds: readonly Reconciler[],
  limit: number,
  only?: readonly { kind: string; key: string }[],
  options: { onLapse?: (kind: string) => void; revive?: boolean } = {},
): Promise<ClaimedScope[]> {
  if (!kinds.length) return [];
  const token = crypto.randomUUID();
  const order = sql.join(
    kinds.map(
      (reconciler, position) =>
        sql`(${reconciler.scope}::text, ${reconciler.lane}::text, ${position}::int)`,
    ),
    sql`, `,
  );
  // A member's reconcile-now names its scopes.
  const restrict = (d: SQL) =>
    only
      ? sql`AND (${d}."scopeKind", ${d}."scopeKey") IN (SELECT o.kind, o.key FROM jsonb_to_recordset(${JSON.stringify(only)}::jsonb) AS o(kind text, key text))`
      : sql``;
  const settlementReady = sql`AND NOT ${allocationWaitsForSettlement(sql`d`, restrict(sql`settlement`))}`;
  const eligible = only
    ? settlementReady
    : sql`${settlementReady} AND ${firstStartAllowed(sql`d."admittedAt" IS NULL`)}`;
  const pick = sql`d."scopeKind", d."scopeKey",
    d."claimToken" IS NOT NULL
      AND coalesce(d."claimDeadline" <= now(), false) AS lapsed`;
  const release = sql`picked.lapsed AND NOT ${!!options.revive}`;
  const result = await q.execute(sql`
    WITH kinds (kind, lane, position) AS (VALUES ${order}),
    classes (routine) AS (VALUES (false), (true)),
    chosen AS MATERIALIZED (
      SELECT kinds.kind, kinds.lane, classes.routine, head.retry FROM kinds CROSS JOIN classes
      CROSS JOIN LATERAL (
        SELECT ${scopeRetryVisit(sql`d`)} AS retry FROM "ScopeDirty" d
        WHERE d.lane = kinds.lane AND d."scopeKind" = kinds.kind AND (d."admittedAt" IS NULL) = classes.routine
          AND ${claimableScope(sql`d`)} ${eligible} ${restrict(sql`d`)}
        ORDER BY d."availableAt", d.seq LIMIT 1
      ) head ORDER BY classes.routine, kinds.position LIMIT 1
    ), picked_batch AS (
      SELECT ${pick} FROM "ScopeDirty" d
      WHERE d.lane = (SELECT lane FROM chosen) AND d."scopeKind" = (SELECT kind FROM chosen)
        AND (d."admittedAt" IS NULL) = (SELECT routine FROM chosen)
        AND ${claimableScope(sql`d`)} ${eligible} ${restrict(sql`d`)}
        AND (${only !== undefined} OR (NOT (SELECT retry FROM chosen) AND NOT ${scopeRetryVisit(sql`d`)}))
       ORDER BY d."availableAt", d.seq LIMIT ${limit} FOR UPDATE SKIP LOCKED
    ), picked_retry AS (
      SELECT ${pick} FROM "ScopeDirty" d
      WHERE d.lane = (SELECT lane FROM chosen) AND d."scopeKind" = (SELECT kind FROM chosen)
        AND (d."admittedAt" IS NULL) = (SELECT routine FROM chosen)
        AND ${claimableScope(sql`d`)} ${eligible} ${restrict(sql`d`)}
        AND ${only === undefined} AND (SELECT retry FROM chosen)
        AND ${scopeRetryVisit(sql`d`)}
       ORDER BY d."availableAt", d.seq LIMIT 1 FOR UPDATE SKIP LOCKED
    ), picked AS (
      SELECT * FROM picked_batch UNION ALL SELECT * FROM picked_retry
    )
    UPDATE "ScopeDirty" d SET
      attempts = CASE WHEN picked.lapsed THEN ${scopeRetry.attempts(sql`d.attempts + 1`)} ELSE d.attempts END,
      "availableAt" = CASE WHEN ${release} THEN ${scopeRetry.at(sql`d.attempts + 1`, sql`now() + ${backoffInterval(sql`d.attempts`)}`)} ELSE d."availableAt" END,
      "waitCause" = CASE WHEN NOT picked.lapsed THEN nullif(d."waitCause", ${kernelWaitCause.enum.quiet_hours}) END,
      "lastError" = CASE WHEN picked.lapsed THEN ${rawError(new ClaimLapsedError())} ELSE d."lastError" END,
      "claimToken" = CASE WHEN NOT (${release}) THEN ${token}::uuid END,
      "admittedAt" = CASE WHEN ${drainAdmitsOvernight()} THEN d."admittedAt"
        ELSE coalesce(d."admittedAt", now()) END,
      "claimDeadline" = CASE WHEN NOT (${release}) THEN now() + ${leaseInterval(CLAIM_LEASE_MS)} END,
      "claimedSeq" = d.seq
    FROM picked WHERE (d."scopeKind", d."scopeKey") = (picked."scopeKind", picked."scopeKey")
    RETURNING d."scopeKind", d."scopeKey", d.seq, d.attempts, d.conflicts, d.reason,
      d."admittedAt" IS NULL AS routine,
      ${isoText(sql`d."updatedAt"`)} AS "updatedAt", ${isoText(sql`d."claimDeadline"`)} AS deadline`);
  const claimed = decodeRows(result, scopeClaimRow);
  for (const row of claimed) {
    touchDrainWork("scope", row.scopeKind, row.scopeKey);
    if (!row.deadline) options.onLapse?.(row.scopeKind);
  }
  return claimed.flatMap((row) =>
    row.deadline
      ? [
          {
            kind: row.scopeKind,
            key: row.scopeKey,
            seq: row.seq,
            attempts: row.attempts,
            conflicts: row.conflicts,
            reason: row.reason,
            dirtiedAt: row.updatedAt,
            deadline: row.deadline,
            token,
            routine: row.routine,
          },
        ]
      : [],
  );
}

/** Claim from one lane, upstream kinds first. */
export const claimScopes = (
  q: Q,
  registry: KernelRegistry,
  lane: string,
  limit: number,
  only?: readonly { kind: string; key: string }[],
  revive = false,
): Promise<ClaimedScope[]> =>
  claimScopeBatch(
    q,
    scopeClaimOrder(registry).filter((reconciler) => reconciler.lane === lane),
    limit,
    only,
    { revive },
  );

/** Count the shared live slots used by both admission and Background Work. */
export const livePartitionClaims = (partition: SQL, at: SQL): SQL => sql`(
  (SELECT count(*) FROM "Ask" WHERE "claimPartition" = ${partition} AND "claimToken" IS NOT NULL AND "claimDeadline" > ${at} AND "cancelledAt" IS NULL)
  + (SELECT count(*) FROM "Pass" WHERE "claimPartition" = ${partition} AND "claimToken" IS NOT NULL AND "claimDeadline" > ${at} AND "cancelledAt" IS NULL)
)::int`;

/** Serialize only slot admission; no network work holds this transaction. */
async function withPartition<T>(
  db: Database,
  limit: ClaimLimit | undefined,
  empty: T,
  work: (q: Q, available: number) => Promise<T>,
  full?: (q: Q) => Promise<boolean>,
): Promise<T> {
  if (!limit) return work(repositoryQueries(db), Number.MAX_SAFE_INTEGER);
  if (!limit.partition || !Number.isInteger(limit.slots) || limit.slots < 1)
    throw new Error("Invalid claim partition");
  let parked = false;
  const result = await repositoryTransactionDatabase(db, async (tx) => {
    const q = repositoryQueries(tx);
    await q.execute(
      sql`SELECT pg_advisory_xact_lock(hashtextextended('kernel.partition:' || ${limit.partition}, 0))`,
    );
    const held = await q.execute<{ n: number }>(
      sql`SELECT ${livePartitionClaims(sql`${limit.partition}`, sql`now()`)} AS n`,
    );
    const available = Math.max(0, limit.slots - (held.rows[0]?.n ?? 0));
    if (available) return work(q, available);
    parked = (await full?.(q)) ?? false;
    return empty;
  });
  if (parked) await wakeClaimRecovery(new Date(Date.now() + 15_000), db);
  return result;
}

/** Slot admission stops before production, so an Ask has no error for this wait. */
async function parkPartition(
  q: Q,
  match: SQL,
  table: "Ask" | "Pass",
  limit?: ClaimLimit,
): Promise<boolean> {
  const result = await q.execute<{
    name: string;
    key: string;
  }>(sql`UPDATE ${sql.raw(`"${table}"`)} SET "claimPartition" = ${limit?.partition ?? null},
    "waitCause" = ${kernelWaitCause.enum.provider_capacity}, ${table === "Ask" ? sql`"lastError" = NULL,` : sql``}
    "availableAt" = now() + ${contentionBackoff(sql`${sql.identifier(table)}`)}, "updatedAt" = now()
    WHERE ${match} AND "cancelledAt" IS NULL AND "availableAt" <= now()
      AND attempts < "maxAttempts"
      AND ${
        table === "Ask"
          ? sql`state = ${ASK.queued} AND ("claimToken" IS NULL OR "claimDeadline" <= now())`
          : sql`"doneAt" IS NULL AND ${passFreeAt(sql`"Pass"`)} <= now()`
      } RETURNING ${table === "Ask" ? sql`''::text AS name, id::text AS key` : sql`name, key`}`);
  for (const row of result.rows)
    touchDrainWork(table === "Ask" ? "ask" : "pass", row.name, row.key);
  return result.rows.length > 0;
}

/** Inline withAsk uses the same slot admission as queued Ask and Pass claims. */
export async function claimAsk(
  db: Database,
  id: string,
  limit?: ClaimLimit,
  runOwner?: AskRunOwner,
): Promise<{
  token: string;
  attempts: number;
  deadline: Date;
  wakeVersion: number;
} | null> {
  const token = crypto.randomUUID();
  const eligible = runOwner
    ? hasEligibleAskRun(sql`"Ask"`, sql`${runOwner}`)
    : sql`true`;
  const row = await withPartition<{
    attempts: number;
    deadline: string;
    wakeVersion: number;
  } | null>(
    db,
    limit,
    null,
    async (q) => {
      const result = await q.execute<{
        attempts: number;
        deadline: string;
        wakeVersion: number;
      }>(sql`
      UPDATE "Ask" SET "admittedAt" = coalesce("admittedAt", now()), "claimToken" = ${token}::uuid, "claimPartition" = ${limit?.partition ?? null},
        "claimDeadline" = now() + ${leaseInterval(CLAIM_LEASE_MS)}
      WHERE id = ${id}::uuid AND state = ${ASK.queued} AND "cancelledAt" IS NULL
        AND "availableAt" <= now() AND attempts < "maxAttempts" AND ("claimToken" IS NULL OR "claimDeadline" <= now())
        AND ${eligible}
        AND NOT ${settledWithoutAnswerSql(sql`"Ask"`)}
      RETURNING attempts, "wakeVersion", ${isoText(sql`"claimDeadline"`)} AS deadline`);
      return result.rows[0] ?? null;
    },
    async (q) => {
      return parkPartition(
        q,
        sql`id = ${id}::uuid AND ${eligible}`,
        "Ask",
        limit,
      );
    },
  );
  if (!row) return null;
  const deadline = new Date(row.deadline);
  await wakeClaimRecovery(deadline, db);
  return { ...row, token, deadline };
}

/** External dispatch shares Ask and Pass partition admission before marking sent. */
export async function claimExternalAskRow(
  db: Database,
  kind: AskKind,
  options: {
    id: string;
    executor: string;
    leaseMs: number;
  },
): Promise<{
  id: string;
  token: string;
  input: unknown;
  deadline: Date;
} | null> {
  const token = crypto.randomUUID();
  const row = await withPartition<{
    id: string;
    input: unknown;
    deadline: string;
  } | null>(
    db,
    kind.claimLimit,
    null,
    async (q) => {
      const result = await q.execute<{
        id: string;
        input: unknown;
        deadline: string;
      }>(sql`
        UPDATE "Ask" SET "admittedAt"=coalesce("admittedAt",now()), state=${ASK.queued}, "sentAt"=NULL,
          "claimToken"=${token}::uuid,
          "claimPartition"=${kind.claimLimit?.partition ?? null},
          "claimDeadline"=clock_timestamp()+${leaseInterval(options.leaseMs)}, executor=${options.executor}, "waitCause"=NULL
        WHERE id=${options.id}::uuid AND feature=${kind.feature} AND "cancelledAt" IS NULL
          AND NOT ${settledWithoutAnswerSql(sql`"Ask"`)}
          AND "availableAt"<=clock_timestamp() AND attempts < "maxAttempts"
          AND state=${ASK.queued} AND ("claimDeadline" IS NULL OR "claimDeadline"<=clock_timestamp())
        RETURNING id, input, ${isoText(sql`"claimDeadline"`)} AS deadline`);
      return result.rows[0] ?? null;
    },
    async (q) => {
      return parkPartition(
        q,
        sql`id=${options.id}::uuid AND feature=${kind.feature}`,
        "Ask",
        kind.claimLimit,
      );
    },
  );
  if (!row) return null;
  const deadline = new Date(row.deadline);
  await wakeClaimRecovery(deadline, db);
  return { ...row, token, deadline };
}

export type ClaimedAsk = {
  wakeVersion: number;
  id: string;
  inputHash: string;
  feature: string;
  input: unknown;
  attempts: number;
  token: string;
  deadline: Date;
};

/** Claim queued asks whose producer this runtime can run. */
export async function claimAsks(
  db: Database,
  kinds: readonly AskKind[],
  limit: number,
): Promise<ClaimedAsk[]> {
  const recovery = askRecoveryPolicies(kinds);
  const groups = new Map<
    string,
    { features: string[]; limit: ClaimLimit | undefined }
  >();
  for (const kind of kinds) {
    const key = kind.claimLimit?.partition ?? "";
    const group = groups.get(key) ?? { features: [], limit: kind.claimLimit };
    if (group.limit?.slots !== kind.claimLimit?.slots)
      throw new Error("Claim partition has inconsistent slot counts");
    group.features.push(kind.feature);
    groups.set(key, group);
  }
  if (!groups.size) return [];
  // Only active partitions need an admission lock. A new due Ask also wakes
  // the runner, while each claim still rechecks its deadline under the lock.
  const { rows } = await repositoryQueries(db).execute<{ feature: string }>(
    sql`SELECT DISTINCT feature FROM "Ask"
    WHERE ${runnerAsk(
      sql`"Ask"`,
      kinds.map((kind) => kind.feature),
      recovery,
    )}
      AND ${coalesceAskAvailability(sql`"Ask"`)} <= now() AND ${firstStartAllowed(askRoutineSql(sql`"Ask"`))}`,
  );
  const due = new Set(rows.map(({ feature }) => feature));
  const claimed: ClaimedAsk[] = [];
  for (const group of groups.values()) {
    if (claimed.length >= limit) break;
    const features = group.features.filter((feature) => due.has(feature));
    if (!features.length) continue;
    const page = await claimAskGroup(
      db,
      features,
      limit - claimed.length,
      group.limit,
      recovery,
    );
    if (page[0]) await wakeClaimRecovery(page[0].deadline, db);
    for (const row of page) touchDrainWork("ask", "", row.id);
    claimed.push(...page);
  }
  return claimed;
}

async function claimAskGroup(
  db: Database,
  features: readonly string[],
  count: number,
  partition: ClaimLimit | undefined,
  recovery: AskRecoveryPolicies,
): Promise<ClaimedAsk[]> {
  return withPartition<ClaimedAsk[]>(
    db,
    partition,
    [],
    async (q, available) => {
      const limit = Math.min(count, available);
      const result = await q.execute<{
        id: string;
        wakeVersion: number;
        inputHash: string;
        feature: string;
        input: unknown;
        attempts: number;
        deadline: string;
        token: string;
      }>(sql`
    WITH picked AS (
      SELECT id FROM "Ask"
      WHERE ${runnerAsk(sql`"Ask"`, features, recovery)} AND ${coalesceAskAvailability(sql`"Ask"`)} <= now() AND ${firstStartAllowed(askRoutineSql(sql`"Ask"`))}
      ORDER BY "availableAt", "createdAt" LIMIT ${limit}
      FOR UPDATE SKIP LOCKED
    )
    UPDATE "Ask" a SET "waitCause" = CASE WHEN a."waitCause" NOT IN (${kernelWaitCause.enum.quiet_hours},${kernelWaitCause.enum.gate_contention}) THEN a."waitCause" END, "admittedAt" = CASE WHEN ${drainAdmitsOvernight()} THEN a."admittedAt"
      ELSE coalesce(a."admittedAt", now()) END, "claimToken" = gen_random_uuid(), "claimPartition" = ${partition?.partition ?? null},
      "claimDeadline" = now() + ${leaseInterval(CLAIM_LEASE_MS)}
    FROM picked WHERE a.id = picked.id
    RETURNING a.id, a."wakeVersion", a."inputHash", a.feature, a.input, a.attempts, a."claimToken" AS token, ${isoText(sql`a."claimDeadline"`)} AS deadline`);
      return result.rows.map((row) => ({
        ...row,
        deadline: new Date(row.deadline),
      }));
    },
    async (q) => {
      return parkPartition(
        q,
        sql`feature = ANY(${textArrayParam(features)})`,
        "Ask",
        partition,
      );
    },
  );
}

export type ClaimedPass = {
  wakeVersion: number;
  name: string;
  key: string;
  cursor: unknown;
  attempts: number;
  transientFailures: number;
  token: string;
  deadline: Date;
  recoveryAt: Date;
  retryingExhausted: boolean;
  /** Routine work: its waits and recovery fall in work windows. */
  routine: boolean;
  /** When the admitting window closes, for routine work. */
};

/** Priority follows the originating Run's member request. */
export const passOrder = (): SQL =>
  sql`${memberRunForPassSql(sql`"Pass"`)} DESC, "availableAt", "createdAt", name, key`;

export {
  PASS_MEMBER_KEY,
  promotedPassCursorSql,
} from "~/server/kernel/pass-timing";

/**
 * SQL true when a Pass row is routine work (ADR 0030): its declaration says
 * `routine`, or says `run` and no member requested its Run, and no member
 * promoted the row.
 */

/** A Run requester is immediate if the member started or promoted its work. */

/** The Pass name each isolate served last; the next claim starts after it. */
let lastPassName: string | undefined;

/**
 * Due Pass names in claim order: a member's Run first, then every other name
 * in turn after the one served last, so a name with many due rows cannot
 * hold the others back. A new isolate starts at a random name, as scope
 * batches do.
 */
function passTurnOrder(
  due: readonly { name: string; member: boolean }[],
  served: string | undefined,
  priority: ReadonlySet<string>,
  random = Math.random,
): string[] {
  const names = [...new Set(due.map((row) => row.name))].sort();
  if (!names.length) return [];
  const after = served === undefined ? -1 : names.findIndex((n) => n > served);
  const start =
    served === undefined
      ? Math.floor(random() * names.length)
      : after < 0
        ? 0
        : after;
  const turn = (name: string) =>
    (names.indexOf(name) - start + names.length) % names.length;
  const member = new Set(
    due.filter((row) => row.member).map((row) => row.name),
  );
  const rank = (name: string) =>
    member.has(name)
      ? 2
      : !priority.has(served ?? "") && priority.has(name)
        ? 1
        : 0;
  return [...names].sort((a, b) => rank(b) - rank(a) || turn(a) - turn(b));
}

/**
 * Claim one due Pass page. Routine pages are due only inside a work window's
 * admission period, so a closed window claims only immediate work. Pass names
 * take turns ({@link passTurnOrder}); within a name, rows claim in
 * {@link passOrder}.
 */
export async function claimPass(
  db: Database,
  passes: readonly Pass[],
): Promise<ClaimedPass | null> {
  const candidates = await repositoryQueries(db).execute<{
    name: string;
    member: boolean;
  }>(sql`SELECT name, bool_or(${memberRunForPassSql(sql`"Pass"`)}) AS member FROM "Pass"
    WHERE ${runnerPass(
      sql`"Pass"`,
      passes,
    )} AND ${passFreeAt(sql`"Pass"`)} <= now() AND ${firstStartAllowed(passRoutineSql(sql`"Pass"`))}
    GROUP BY name`);
  const priority = new Set(
    passes.filter((pass) => pass.routinePriority).map((pass) => pass.name),
  );
  for (const name of passTurnOrder(candidates.rows, lastPassName, priority)) {
    const pass = passes.find((entry) => entry.name === name);
    if (!pass) continue;
    // Unrestricted Run pages still use the two deliveries reserved from
    // coordinator work and get first choice within their Pass name.
    const claimed =
      (pass.claimLimit?.cursorFlag
        ? await claimPassGroup(db, pass, true)
        : null) ?? (await claimPassGroup(db, pass));
    if (claimed) {
      lastPassName = claimed.name;
      await wakeClaimRecovery(claimed.recoveryAt, db);
      return claimed;
    }
  }
  return null;
}

// A revival keeps its exhausted count while it holds a claim. A failed
// revival advances to maxAttempts + 1 until a successful page resets it.
async function claimPassGroup(
  db: Database,
  pass: Pass,
  unrestricted = false,
): Promise<ClaimedPass | null> {
  const limit = unrestricted ? undefined : pass.claimLimit;
  const cursorFlag = pass.claimLimit?.cursorFlag;
  const matches = cursorFlag
    ? sql`coalesce("Pass".cursor ? ${cursorFlag}, false) = ${!unrestricted}`
    : sql`true`;
  return withPartition<ClaimedPass | null>(
    db,
    limit,
    null,
    async (q) => {
      const token = crypto.randomUUID();
      const result = await q.execute<{
        wakeVersion: number;
        name: string;
        key: string;
        cursor: unknown;
        attempts: number;
        transientFailures: number;
        deadline: string | null;
        recoveryAt: string;
        retryingExhausted: boolean;
        routine: boolean;
      }>(sql`
    WITH picked AS (
      SELECT name, key,
        ${passRetry.attempts(sql`attempts + ("claimToken" IS NOT NULL AND "claimPartition" IS DISTINCT FROM ${PASS_DEPLOY_FENCE})::int`)} AS spent,
        ${pass.retryExhausted === true} AND attempts >= "maxAttempts" AND "claimToken" IS NULL AS reviving,
        "claimToken" IS NOT NULL AND "claimPartition" IS DISTINCT FROM ${PASS_DEPLOY_FENCE} AS lapsed, "maxAttempts",
        ${passRoutineSql(sql`"Pass"`)} AS routine
      FROM "Pass"
      WHERE ${runnerPass(sql`"Pass"`, [pass])} AND ${matches} AND ${passFreeAt(sql`"Pass"`)} <= now() AND ${firstStartAllowed(passRoutineSql(sql`"Pass"`))}
      ORDER BY ${passOrder()} LIMIT 1
      FOR UPDATE SKIP LOCKED
    )
    UPDATE "Pass" p SET attempts = picked.spent, "waitCause" = CASE WHEN p."waitCause" NOT IN (${kernelWaitCause.enum.quiet_hours},${kernelWaitCause.enum.gate_contention}) THEN p."waitCause" END,
      "transientFailures" = CASE WHEN picked.lapsed OR picked.reviving THEN 0 ELSE p."transientFailures" END,
      "availableAt" = CASE WHEN ${pass.retryExhausted === true} AND NOT picked.reviving
        THEN ${exhaustionRetry(sql`picked."maxAttempts"`).at(sql`picked.spent`, sql`p."availableAt"`)} ELSE p."availableAt" END,
      "lastError" = CASE WHEN picked.lapsed THEN ${rawError(new ClaimLapsedError())} ELSE p."lastError" END,
      "admittedAt" = CASE WHEN picked.routine AND ${drainAdmitsOvernight()} THEN p."admittedAt"
        ELSE coalesce(p."admittedAt", now()) END,
      "claimToken" = CASE WHEN picked.reviving OR picked.spent < picked."maxAttempts" THEN ${token}::uuid END,
      "claimPartition" = ${limit?.partition ?? null},
      "claimDeadline" = CASE WHEN picked.reviving OR picked.spent < picked."maxAttempts" THEN now() + ${leaseInterval(CLAIM_LEASE_MS)} END
      ${
        pass.restartFloorMs
          ? sql`, cursor = CASE WHEN picked.reviving OR picked.spent < picked."maxAttempts"
              AND NOT coalesce(p.cursor ? 'censusStartedAt', false)
            THEN coalesce(nullif(p.cursor, 'null'::jsonb), '{}'::jsonb)
              || jsonb_build_object('censusStartedAt', now()::timestamp)
            ELSE p.cursor END`
          : sql``
      }
    FROM picked WHERE p.name = picked.name AND p.key = picked.key
    RETURNING p.name, p.key, CASE WHEN jsonb_typeof(p.cursor) = 'object'
      THEN p.cursor - ${PASS_MEMBER_KEY}::text ${pass.restartFloorMs ? sql`- 'censusStartedAt'::text` : sql``}
      ELSE p.cursor END AS cursor, p."wakeVersion", p.attempts, p."transientFailures", ${isoText(sql`p."claimDeadline"`)} AS deadline,
      ${isoText(passRecoveryAt(sql`p`))} AS "recoveryAt", picked.reviving AS "retryingExhausted", picked.routine`);
      const row = result.rows[0];
      return row?.deadline
        ? {
            ...row,
            token,
            deadline: new Date(row.deadline),
            recoveryAt: new Date(row.recoveryAt),
          }
        : null;
    },
    async (q) => {
      return parkPartition(
        q,
        sql`name = ${pass.name} AND ${matches}`,
        "Pass",
        limit,
      );
    },
  );
}

/**
 * The next time the runner can claim work: the least `freeAt` over the rows
 * its claim statements select, built from the same predicates
 * (`claimableScope`, `runnerAsk`, `runnerPass`), plus the deadline of a sent
 * Ask's claim, whose expiry `expireAsks` settles at the runner's start. Rows no
 * runner claim selects (terminal, hosted, externally executed, unregistered,
 * cancelled or done work) never count, so a delivery offers a successor only
 * for claimable work. Scope heads come from `ScopeDirty_claim_idx` and held
 * claims from `ScopeDirty_held_idx`. Work counts at the eligibility time its
 * claim uses. A closed window offers no routine wake.
 * Scalar SQL, also the drain's `next`.
 */
export const nextWakeSql = async (
  registry: KernelRegistry,
  options: {
    /** Only this class's work, for that class's wake slot. */
    only?: WorkClass;
  } = {},
): Promise<SQL> => {
  const recovery = askRecoveryPolicies(registry.asks.values());
  const ofClass = (routine: SQL) =>
    options.only === "routine"
      ? sql`AND ${routine}`
      : options.only === "immediate"
        ? sql`AND NOT ${routine}`
        : sql``;
  const passTerm = sql`(SELECT min(${passEligibleAt(sql`"Pass"`)}) FROM "Pass"
      WHERE ${runnerPass(sql`"Pass"`, [...registry.passes.values()])}
        ${ofClass(passRoutineSql(sql`"Pass"`))})`;
  const askTerm = sql`(SELECT min(${askEligibleAt(sql`"Ask"`)}) FROM "Ask"
      WHERE ${runnerAsk(
        sql`"Ask"`,
        runnerAskKinds(registry).map((kind) => kind.feature),
        recovery,
      )} ${ofClass(askRoutineSql(sql`"Ask"`))})`;
  const recoveryTerm =
    options.only === "immediate"
      ? sql`NULL::timestamp`
      : sql`(SELECT min(${firstStartAtSql(terminalAskRecoveryAt(sql`a`), sql`true`)})
      FROM "Ask" a WHERE ${terminalAskRecovery(sql`a`, recovery)})`;
  const kinds = [...registry.reconcilers.values()];
  const known = sql`(VALUES ${sql.join(
    kinds.map(
      (reconciler) =>
        sql`(${reconciler.lane}::text, ${reconciler.scope}::text)`,
    ),
    sql`, `,
  )}) AS known(lane, kind)`;
  const unheldScopeEligible = firstStartAtSql(
    sql`d."availableAt"`,
    sql`d."admittedAt" IS NULL`,
  );
  const scopeClass = ofClass(sql`d."admittedAt" IS NULL`);
  const scopes = kinds.length
    ? sql`(SELECT min(head.eligible) FROM ${known} CROSS JOIN LATERAL (
        SELECT ${unheldScopeEligible} AS eligible
        FROM "ScopeDirty" d
        WHERE d.lane = known.lane AND d."scopeKind" = known.kind
          AND d."claimToken" IS NULL
          AND ${unheldScopeEligible} IS NOT NULL ${scopeClass}
        ORDER BY d."availableAt", d.seq LIMIT 1) head),
    (SELECT min(${scopeEligibleAt(sql`d`)}) FROM "ScopeDirty" d
      WHERE d."claimToken" IS NOT NULL
        AND (d.lane, d."scopeKind") IN (SELECT lane, kind FROM ${known}) ${scopeClass})`
    : sql`NULL::timestamp`;
  const driftTerm =
    options.only === "routine"
      ? sql`NULL::timestamp`
      : sql`(SELECT now()::timestamp FROM "Drift" p
          JOIN "ScopeState" s USING ("scopeKind", "scopeKey")
          WHERE ${cubbyDriftCheckWhere(sql`s."firstGap"`)}
          LIMIT 1)`;
  if (options.only === "routine")
    return sql`(SELECT least(${scopes}, ${askTerm}, ${passTerm}, ${recoveryTerm})::timestamp)`;
  return sql`(
  SELECT least(
    ${scopes},
    ${askTerm},
    ${recoveryTerm},
    ${driftTerm},
    (SELECT min("claimDeadline") FROM "Ask" WHERE state = ${ASK.sent} AND "cancelledAt" IS NULL
      AND feature = ANY(${textArrayParam([...registry.asks.keys()])})),
    ${passTerm}
  )::timestamp)`;
};

/**
 * Retain orphaned work for inspection without spinning the queue on
 * unclaimable rows. A dirty scope of a kind this runtime has no reconciler for
 * is reported Stuck once, through ScopeState, without spending attempts:
 * during a deploy the previous Worker meets scopes queued for the next one's
 * reconcilers, which must stay claimable once that Worker runs. Claims and the
 * next wake already skip unregistered kinds.
 */
export async function stopUnregisteredWork(
  db: Database,
  registry: KernelRegistry,
): Promise<void> {
  // Its predicates cannot use an index, so each isolate checks on an interval.
  const checked = lastUnregisteredCheck.get(registry) ?? 0;
  if (Date.now() - checked < UNREGISTERED_CHECK_MS) return;
  const unregistered = await repositoryQueries(db).execute<{
    kind: string;
    key: string;
  }>(sql`
    WITH scopes AS (
      UPDATE "ScopeDirty" SET "claimToken" = NULL, "claimDeadline" = NULL,
        "lastError" = ${UNREGISTERED_RECONCILER} || "scopeKind"
      WHERE NOT ("scopeKind" = ANY(${textArrayParam([...registry.reconcilers.keys()])})) AND attempts < ${MAX_SCOPE_ATTEMPTS}
        AND "lastError" IS DISTINCT FROM ${UNREGISTERED_RECONCILER} || "scopeKind"
        AND ("claimToken" IS NULL OR "claimDeadline" <= now()) RETURNING "scopeKind", "scopeKey", "lastError"
    ), asks AS (
      UPDATE "Ask" SET attempts = "maxAttempts", "lastError" = ${UNREGISTERED_ASK_KIND} || feature,
        "claimToken" = NULL, "claimDeadline" = NULL
      WHERE NOT (feature = ANY(${textArrayParam([...registry.asks.keys()])})) AND attempts < "maxAttempts"
        AND state IN (${ASK.queued}, ${ASK.sent}) AND ("claimToken" IS NULL OR "claimDeadline" <= now())
    ), retired_passes AS (
      UPDATE "Pass" SET "cancelledAt" = now(),
        "claimToken" = NULL, "claimDeadline" = NULL
      WHERE name = 'needs-you.decide'
        AND "doneAt" IS NULL AND "cancelledAt" IS NULL AND ("claimToken" IS NULL OR "claimDeadline" <= now())
    ), passes AS (
      UPDATE "Pass" SET attempts = "maxAttempts", "lastError" = 'Unregistered Pass: ' || name,
        "claimToken" = NULL, "claimDeadline" = NULL
      WHERE name <> 'needs-you.decide'
        AND NOT (name = ANY(${textArrayParam([...registry.passes.keys()])})) AND attempts < "maxAttempts"
        AND "doneAt" IS NULL AND "cancelledAt" IS NULL AND ("claimToken" IS NULL OR "claimDeadline" <= now())
    ) INSERT INTO "ScopeState" ("scopeKind", "scopeKey", version, rules, stage, "errorClass", error)
      SELECT "scopeKind", "scopeKey", 0, 'unregistered', ${"stuck"}, ${"failed"}, "lastError" FROM scopes
      ON CONFLICT ("scopeKind", "scopeKey") DO UPDATE SET stage = ${"stuck"}, "errorClass" = ${"failed"}, error = excluded.error
      RETURNING "scopeKind" AS kind, "scopeKey" AS key`);
  if (unregistered.rows.length)
    await syncWorkItemsForScopes(
      repositoryQueries(db),
      unregistered.rows,
      workItemConsumers(registry),
    );
  lastUnregisteredCheck.set(registry, Date.now());
}

/** Clear funding waits atomically; version live holders so an older refusal cannot put them back. */
export async function releaseFundingWaits(
  db: Database,
  now = new Date(),
): Promise<number> {
  // Reset is immediate in database time, even when the caller’s clock is ahead.
  const available = sql`least(${now.toISOString()}::timestamp, now())`;
  const result = await repositoryQueries(db).execute<{ n: number }>(sql`
    WITH asks AS (
      UPDATE "Ask" SET "availableAt" = CASE WHEN "waitCause" = ${kernelWaitCause.enum.funding} THEN ${available} ELSE "availableAt" END,
        "waitCause" = CASE WHEN "waitCause" = ${kernelWaitCause.enum.funding} THEN NULL ELSE "waitCause" END,
        "wakeVersion" = "wakeVersion" + 1, "updatedAt" = ${now.toISOString()}::timestamp
      WHERE state IN (${ASK.queued}, ${ASK.sent}) AND "cancelledAt" IS NULL
        AND ("waitCause" = ${kernelWaitCause.enum.funding} OR "claimToken" IS NOT NULL)
      RETURNING id
    ), passes AS (
      UPDATE "Pass" SET "availableAt" = ${available},
        "waitCause" = CASE WHEN "waitCause" = ${kernelWaitCause.enum.funding} THEN NULL ELSE "waitCause" END,
        "wakeVersion" = "wakeVersion" + 1, "updatedAt" = ${now.toISOString()}::timestamp
      WHERE "doneAt" IS NULL AND "cancelledAt" IS NULL
        AND "waitCause" = ${kernelWaitCause.enum.funding}
        AND ("claimToken" IS NULL OR "claimDeadline" <= now())
      RETURNING name
    ) SELECT ((SELECT count(*) FROM asks) + (SELECT count(*) FROM passes))::int AS n`);
  return result.rows[0]?.n ?? 0;
}

/** A matching writer can release a parked probe. External configuration is also checked in daylight. */
export async function releaseParkedProbes(
  db: Database,
  causes: readonly KernelWaitCause[],
  evidence?: string,
): Promise<void> {
  let released = false;
  let admitted = false;
  for (const table of ["Ask", "Pass", "ScopeDirty"] as const) {
    const result = await repositoryQueries(db).execute<{
      admitted: boolean;
    }>(sql`UPDATE ${sql.identifier(table)} SET
      "availableAt" = now(), "waitCause" = NULL
      WHERE "availableAt" = 'infinity'::timestamp AND "claimToken" IS NULL
        AND "waitCause" = ANY(${textArrayParam(causes)})
        ${evidence ? sql`AND strpos("lastError", ${evidence}) > 0` : sql``}
        AND ${table === "ScopeDirty" ? sql`true` : sql`"cancelledAt" IS NULL`} RETURNING "admittedAt" IS NOT NULL AS admitted`);
    released ||= result.rows.length > 0;
    admitted ||= result.rows.some((row) => row.admitted);
  }
  if (released) await wakeAfterCommit(db, { routine: !admitted });
}

/** Short waits on work visited by this drain. Routine work keeps its class. */
export async function drainWorkState(db: Database, registry: KernelRegistry) {
  const recovery = askRecoveryPolicies(registry.asks.values());
  const passes = [...registry.passes.values()];
  const features = runnerAskKinds(registry).map(({ feature }) => feature);
  const scopes = scopeClaimOrder(registry).map(({ scope }) => scope);
  const touched = touchedDrainWork();
  const match = (kind: string, name: SQL, key: SQL) =>
    sql`EXISTS (SELECT FROM touched t WHERE t.kind=${kind}
      AND t.name=${name} AND t.key=${key})`;
  const { rows } = await repositoryQueries(db).execute<{
    at: string | null;
    runnable: number;
    pending: ReturnType<typeof touchedDrainWork>;
  }>(sql`
    WITH touched AS (SELECT * FROM jsonb_to_recordset(${JSON.stringify(touched)}::jsonb)
      AS t(kind text,name text,key text)),
    work AS (
      SELECT ${passFreeAt(sql`p`)} AS at, ${"pass"}::text AS kind, p.name, p.key FROM "Pass" p
      WHERE ${runnerPass(sql`p`, passes)} AND ${match("pass", sql`p.name`, sql`p.key`)}
      UNION ALL
      SELECT CASE WHEN ${terminalAskRecovery(sql`a`, recovery)} THEN ${terminalAskRecoveryAt(sql`a`)}
        ELSE ${coalesceAskAvailability(sql`a`)} END, ${"ask"}::text, '', a.id::text FROM "Ask" a
      WHERE (${runnerAsk(sql`a`, features, recovery)} OR ${terminalAskRecovery(sql`a`, recovery)})
        AND ${match("ask", sql`''::text`, sql`a.id::text`)}
      UNION ALL
      SELECT ${freeAt(sql`d`)} , ${"scope"}::text, d."scopeKind", d."scopeKey" FROM "ScopeDirty" d
      WHERE d."scopeKind" = ANY(${textArrayParam(scopes)})
        AND NOT ${allocationWaitsForSettlement(sql`d`, sql``)}
        AND ${match("scope", sql`d."scopeKind"`, sql`d."scopeKey"`)}
    )
    SELECT ${isoText(sql`min(at) FILTER (WHERE at > now() AND at <= now() + interval '60 seconds')`)} AS at,
      count(*) FILTER (WHERE at <= now())::int AS runnable,
      coalesce(jsonb_agg(jsonb_build_object('kind', kind, 'name', name, 'key', key))
        FILTER (WHERE at > now() AND at <= now() + interval '60 seconds'), '[]'::jsonb) AS pending
    FROM work`);
  return rows[0] ?? { at: null, runnable: 0, pending: [] };
}
