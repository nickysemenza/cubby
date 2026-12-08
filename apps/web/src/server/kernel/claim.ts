/**
 * The one claim module for Postgres kernel work (ADR 0029 section 7):
 * dirty scopes and Asks. A claim is a token with a deadline; it renews,
 * counts attempts, backs off through `availableAt`, waits with a cause,
 * honours cancellation, and is classified by the single failure classifier.
 * A claim past its deadline cannot publish: every publishing write checks
 * the token and a live deadline under a row lock.
 *
 * Scheduled Passes live in HouseholdMachineryDO (`machinery/household`).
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
  repositoryAfterCommit,
  repositoryQueries,
  repositoryTransactionDatabase,
  type RepositoryQueryClient,
} from "~/server/db/repository-access.boundary";
import { databaseWriteFailure, findPgError } from "~/server/errors/db-errors";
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
import { classifyWorkFailure, type WorkFailure } from "~/server/kernel/failure";
import {
  backoffInterval,
  BACKOFF_MAX_MS,
  backoffMs,
  askEligibleAt,
  askRoutineSql,
  coalesceAskAvailability,
  contentionBackoff,
  freeAt,
} from "~/server/kernel/pass-timing";
import {
  drainAdmitsOvernight,
  firstStartAtSql,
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
import { askWork, claimWork, scopeWork } from "~/server/kernel/work-state";
import {
  noteHouseholdMachineryParkedCause,
  wakeMachineryByCause,
} from "~/server/machinery/client";

import { touchDrainWork, touchedDrainWork } from "./context";
import type { AskKind, ClaimLimit, Reconciler } from "./define";
import {
  allocateFairSlots,
  createFairShareState,
  type FairShareBucket,
  type FairShareState,
} from "./fair-share";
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
  | { table: "Ask"; id: string };

const identity = (target: ClaimTarget): SQL => {
  switch (target.table) {
    case "ScopeDirty":
      return sql`"scopeKind" = ${target.kind} AND "scopeKey" = ${target.key}`;
    case "Ask":
      return sql`id = ${target.id}::uuid`;
  }
};
const tableOf = (target: ClaimTarget) => sql.raw(`"${target.table}"`);
const cancellable = (target: ClaimTarget) => target.table !== "ScopeDirty";
const leaseInterval = (ms: number) => sql`make_interval(secs => ${ms / 1000})`;

/** Dirty scopes share bounded hourly revival after exhausting immediate attempts. */
function exhaustionRetry(limit: SQL) {
  return {
    attempts: (next: SQL) => sql`least(${next}, ${limit} + 1)`,
    at: (attempts: SQL, fallback: SQL) =>
      sql`CASE WHEN ${attempts} >= ${limit} THEN now() + ${leaseInterval(BACKOFF_MAX_MS)}
        ELSE ${fallback} END`,
  };
}

const scopeRetry = exhaustionRetry(sql`${MAX_SCOPE_ATTEMPTS}`);

/**
 * PostgreSQL SQLSTATE codes for deterministic constraint and input syntax
 * violations that will fail identically on every retry until inputs change.
 */
const DETERMINISTIC_PG_ERROR_CODES = new Set([
  "23505", // unique_violation
  "23503", // foreign_key_violation
  "23514", // check_violation
  "22P02", // invalid_text_representation
]);

/**
 * True when `error` (or its cause chain) is a deterministic PostgreSQL
 * constraint or input syntax error. Entity shortcode collisions
 * (`Entity_shortcode_unique` / `*_shortcode_unique`) are excluded so callers
 * can retry with a freshly minted code.
 */
export function isDeterministicPgError(error: UnparsedError): boolean {
  const pg = findPgError(error);
  if (!pg?.code || !DETERMINISTIC_PG_ERROR_CODES.has(pg.code)) return false;
  if (
    pg.code === "23505" &&
    (pg.constraint === "Entity_shortcode_unique" ||
      (pg.constraint?.endsWith("_shortcode_unique") ?? false) ||
      (pg.message?.includes("Entity_shortcode_unique") ?? false))
  ) {
    return false;
  }
  return true;
}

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
  target: Extract<ClaimTarget, { table: "Ask" }>,
): Promise<void> {
  await q.execute(sql`
    UPDATE ${tableOf(target)} SET "cancelledAt" = coalesce("cancelledAt", now())
    WHERE ${identity(target)}`);
}

/**
 * Settle a failed claim through the single classifier. Waits spend no
 * attempt and lost claims settle nothing. Transient claims back off
 * without spending an attempt.
 */
export async function settleFailure(
  q: Q,
  target: ClaimTarget,
  token: string,
  attempts: number,
  error: UnparsedError,
  wakeVersion?: number,
): Promise<WorkFailure> {
  const failure = classifyWorkFailure(error);
  const raw = rawError(error);
  const owned = sql`${identity(target)} AND "claimToken" = ${token}::uuid
    ${target.table !== "Ask" ? sql`AND "claimDeadline" > now()` : sql``}`;
  const retry = target.table === "ScopeDirty" ? scopeRetry : null;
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
      const fenced = target.table === "ScopeDirty";
      const { rows } = await q.execute<{ settled: number; released: boolean }>(
        sql`
        UPDATE ${tableOf(target)} SET "claimToken" = NULL, "claimDeadline" = NULL,
          "availableAt" = CASE WHEN ${released} THEN now() ELSE greatest(${next}::timestamp,
            ${target.table === "ScopeDirty" ? scopeRetry.at(sql`attempts`, sql`'-infinity'::timestamp`) : sql`'-infinity'::timestamp`},
            ${cause === "provider_capacity" ? sql`now() + ${contentionBackoff(tableOf(target))}` : sql`'-infinity'::timestamp`}) END,
          "waitCause" = CASE WHEN ${released} THEN NULL ELSE ${cause} END,
          "lastError" = ${raw}, "updatedAt" = now()
        WHERE ${owned}
        RETURNING 1 AS settled, (${released}) AS released`,
      );
      const settled: WorkFailure =
        fenced && !rows.length ? { kind: "interrupted" } : failure;
      const wasReleased = rows[0]?.released === true;
      if (
        settled.kind !== "interrupted" &&
        !wasReleased &&
        (cause === "funding" ||
          cause === "configuration" ||
          cause === "rendition")
      ) {
        await noteHouseholdMachineryParkedCause(
          cause === "funding" ? "funding" : "probe",
        );
      }
      return settled;
    }
    case "transient": {
      const contention = gateContention(error);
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
      if (isDeterministicPgError(error)) {
        return settle(sql`
          UPDATE ${tableOf(target)} SET "claimToken" = NULL, "claimDeadline" = NULL,
            attempts = ${target.table === "ScopeDirty" ? sql`${MAX_SCOPE_ATTEMPTS}` : sql`"maxAttempts"`},
            "availableAt" = 'infinity'::timestamp,
            "waitCause" = NULL, "lastError" = ${raw}
          WHERE ${owned}`);
      }
      return settle(sql`
        UPDATE ${tableOf(target)} SET "claimToken" = NULL, "claimDeadline" = NULL,
          attempts = ${retry?.attempts(sql`attempts + 1`) ?? sql`attempts + 1`},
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
  /** A member decision addressed the scope: its visit recomputes. */
  memberDecided?: boolean;
};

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
const claimableScope = scopeWork.claimable.sql;

const scopeRetryVisit = (d: SQL): SQL =>
  sql`(${d}.attempts >= ${MAX_SCOPE_ATTEMPTS} OR (${d}."lastError" IS NOT NULL AND ${d}."waitCause" IS NULL))`;

const scopeEligibleAt = (d: SQL): SQL =>
  firstStartAtSql(
    sql`CASE WHEN ${scopeWork.handoff.sql(d)} THEN ${d}."availableAt" ELSE ${freeAt(d)} END`,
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
    AND ${askWork.waitedOn.sql(a)} AND (NOT (${askFeatureIn(a, recovery.runOwned)}) OR ${hasEligibleAskRun(a, askRunOwnerMode(a, recovery))})
    AND NOT ${settledWithoutAnswerSql(a)}`;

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
  memberDecided: z.boolean(),
});

export async function claimScopeBatch(
  q: Q,
  kinds: readonly Reconciler[],
  limit: number,
  only?: readonly { kind: string; key: string }[],
  options: {
    onLapse?: (kind: string) => void;
    revive?: boolean;
    preferRoutine?: boolean;
  } = {},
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
  const classOrder = options.preferRoutine
    ? sql`(true, 0), (false, 1)`
    : sql`(false, 0), (true, 1)`;
  const result = await q.execute(sql`
    WITH kinds (kind, lane, position) AS (VALUES ${order}),
    classes (routine, class_pos) AS (VALUES ${classOrder}),
    chosen AS MATERIALIZED (
      SELECT kinds.kind, kinds.lane, classes.routine, head.retry FROM kinds CROSS JOIN classes
      CROSS JOIN LATERAL (
        SELECT ${scopeRetryVisit(sql`d`)} AS retry FROM "ScopeDirty" d
        WHERE d.lane = kinds.lane AND d."scopeKind" = kinds.kind AND (d."admittedAt" IS NULL) = classes.routine
          AND ${claimableScope(sql`d`)} ${eligible} ${restrict(sql`d`)}
        ORDER BY d."availableAt", d.seq LIMIT 1
      ) head ORDER BY classes.class_pos, kinds.position LIMIT 1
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
      d."admittedAt" IS NULL AS routine, d."memberDecided",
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
            memberDecided: row.memberDecided,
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

/** Count live partition claims held by Ask rows. */
export const livePartitionClaims = (partition: SQL, at: SQL): SQL => sql`(
  SELECT count(*) FROM "Ask" WHERE "claimPartition" = ${partition} AND "claimToken" IS NOT NULL AND "claimDeadline" > ${at} AND "cancelledAt" IS NULL
)::int`;

const BACKGROUND_STATEMENT_TIMEOUT_MS = 60_000;

/**
 * Cap `statement_timeout` locally inside a background runner transaction
 * without loosening any tighter outer limit, so `neondb_owner`
 * (`statement_timeout = 0`) cannot pin an origin slot for minutes.
 */
export async function applyBackgroundStatementTimeout(
  q: Pick<RepositoryQueryClient, "execute">,
  statementMs = BACKGROUND_STATEMENT_TIMEOUT_MS,
): Promise<void> {
  await q.execute(sql`
    SELECT set_config(
      'statement_timeout',
      least(
        (SELECT nullif(setting::int, 0) FROM pg_settings WHERE name = 'statement_timeout'),
        ${statementMs}
      )::text,
      true
    )`);
}

/** Run a pure-DB background runner step inside a transaction with a local statement_timeout cap. */
export function withBackgroundStatementTimeout<T>(
  db: Database,
  work: (tx: Database) => Promise<T>,
  statementMs = BACKGROUND_STATEMENT_TIMEOUT_MS,
): Promise<T> {
  return repositoryTransactionDatabase(db, async (tx) => {
    await applyBackgroundStatementTimeout(repositoryQueries(tx), statementMs);
    return work(tx);
  });
}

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
    await applyBackgroundStatementTimeout(q);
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
  limit?: ClaimLimit,
): Promise<boolean> {
  const result = await q.execute<{
    key: string;
  }>(sql`UPDATE "Ask" SET "claimPartition" = ${limit?.partition ?? null},
    "waitCause" = ${kernelWaitCause.enum.provider_capacity}, "lastError" = NULL,
    "availableAt" = now() + ${contentionBackoff(sql`"Ask"`)}, "updatedAt" = now()
    WHERE ${match} AND ${askWork.claimable.sql(sql`"Ask"`)}
    RETURNING id::text AS key`);
  for (const row of result.rows) touchDrainWork("ask", "", row.key);
  return result.rows.length > 0;
}

/** Inline withAsk uses the same slot admission as queued Ask claims. */
export async function claimAsk(
  db: Database,
  id: string,
  limit?: ClaimLimit,
  runOwner?: AskRunOwner,
  options: { allowUndeclaredWait?: boolean } = {},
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
  // An in-line host owns its retry pacing ladder and may claim inside a wait
  // that carries no declared cause (never overriding declared waits or infinity).
  const claimable = options.allowUndeclaredWait
    ? sql`state = ${ASK.queued} AND "cancelledAt" IS NULL AND attempts < "maxAttempts"
        AND ("availableAt" <= now() OR ("waitCause" IS NULL AND isfinite("availableAt")))
        AND ${claimWork.free.sql(sql`"Ask"`)}`
    : askWork.claimable.sql(sql`"Ask"`);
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
      WHERE id = ${id}::uuid AND ${claimable}
        AND ${eligible}
        AND NOT ${settledWithoutAnswerSql(sql`"Ask"`)}
      RETURNING attempts, "wakeVersion", ${isoText(sql`"claimDeadline"`)} AS deadline`);
      return result.rows[0] ?? null;
    },
    async (q) => {
      return parkPartition(q, sql`id = ${id}::uuid AND ${eligible}`, limit);
    },
  );
  if (!row) return null;
  const deadline = new Date(row.deadline);
  await wakeClaimRecovery(deadline, db);
  return { ...row, token, deadline };
}

/** External dispatch shares Ask partition admission before marking sent. */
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
  wakeVersion: number;
} | null> {
  const token = crypto.randomUUID();
  const row = await withPartition<{
    id: string;
    input: unknown;
    deadline: string;
    wakeVersion: number;
  } | null>(
    db,
    kind.claimLimit,
    null,
    async (q) => {
      const result = await q.execute<{
        id: string;
        input: unknown;
        deadline: string;
        wakeVersion: number;
      }>(sql`
        UPDATE "Ask" SET "admittedAt"=coalesce("admittedAt",now()), state=${ASK.queued}, "sentAt"=NULL,
          "claimToken"=${token}::uuid,
          "claimPartition"=${kind.claimLimit?.partition ?? null},
          "claimDeadline"=clock_timestamp()+${leaseInterval(options.leaseMs)}, executor=${options.executor}, "waitCause"=NULL
        WHERE id=${options.id}::uuid AND feature=${kind.feature} AND "cancelledAt" IS NULL
          AND NOT ${settledWithoutAnswerSql(sql`"Ask"`)}
          AND "availableAt"<=clock_timestamp() AND attempts < "maxAttempts"
          AND state=${ASK.queued} AND ("claimDeadline" IS NULL OR "claimDeadline"<=clock_timestamp())
        RETURNING id, input, "wakeVersion", ${isoText(sql`"claimDeadline"`)} AS deadline`);
      return result.rows[0] ?? null;
    },
    async (q) => {
      return parkPartition(
        q,
        sql`id=${options.id}::uuid AND feature=${kind.feature}`,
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

const defaultAskFairState = createFairShareState(
  Math.floor(Math.random() * 1024),
);

type FeatureQuota = { readonly feature: string; readonly quota: number };

function capFeatureQuotas(
  quotas: readonly FeatureQuota[],
  available: number,
): FeatureQuota[] {
  const total = quotas.reduce((sum, entry) => sum + entry.quota, 0);
  if (total <= available) return [...quotas];
  // Preserve breadth across features when partition capacity is tighter than
  // requested quotas: distribute 1 slot per feature in order until filled.
  const counts = new Map<string, number>();
  let remaining = available;
  while (remaining > 0) {
    let progressed = false;
    for (const entry of quotas) {
      if (remaining <= 0) break;
      const used = counts.get(entry.feature) ?? 0;
      if (used < entry.quota) {
        counts.set(entry.feature, used + 1);
        remaining -= 1;
        progressed = true;
      }
    }
    if (!progressed) break;
  }
  return quotas
    .map((entry) => ({
      feature: entry.feature,
      quota: counts.get(entry.feature) ?? 0,
    }))
    .filter((entry) => entry.quota > 0);
}

/** Claim queued asks whose producer this runtime can run using fair-share WDRR across features and partitions. */
export async function claimAsks(
  db: Database,
  kinds: readonly AskKind[],
  limit: number,
  options: { fairState?: FairShareState } = {},
): Promise<ClaimedAsk[]> {
  if (!kinds.length || limit <= 0) return [];
  const recovery = askRecoveryPolicies(kinds);
  const partitionLimits = new Map<string, ClaimLimit | undefined>();
  for (const kind of kinds) {
    const key = kind.claimLimit?.partition ?? "";
    if (partitionLimits.has(key)) {
      if (partitionLimits.get(key)?.slots !== kind.claimLimit?.slots)
        throw new Error("Claim partition has inconsistent slot counts");
    } else {
      partitionLimits.set(key, kind.claimLimit);
    }
  }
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
  const dueKinds = kinds.filter((kind) => due.has(kind.feature));
  if (!dueKinds.length) return [];

  const fairState = options.fairState ?? defaultAskFairState;
  const exhaustedFeatures = new Set<string>();
  const fullPartitions = new Set<string>();
  const claimed: ClaimedAsk[] = [];

  // Pass 0 allocates fair-share quotas across all due features; Pass 1 is a
  // work-conserving refill when a feature had fewer rows than its quota or a
  // partition reached its slot cap.
  for (let pass = 0; pass < 2 && claimed.length < limit; pass++) {
    const remaining = limit - claimed.length;
    const buckets: FairShareBucket<AskKind>[] = dueKinds
      .filter(
        (kind) =>
          !exhaustedFeatures.has(kind.feature) &&
          !fullPartitions.has(kind.claimLimit?.partition ?? ""),
      )
      .map((kind) => ({
        id: kind.feature,
        item: kind,
        weight: kind.schedulingWeight ?? 1,
        maxSlots: kind.claimLimit?.slots,
      }));
    if (!buckets.length) break;

    const allocations = allocateFairSlots(buckets, remaining, fairState);
    if (!allocations.length) break;

    const byPartition = new Map<
      string,
      {
        limit: ClaimLimit | undefined;
        quotas: FeatureQuota[];
      }
    >();
    for (const allocation of allocations) {
      const partitionKey = allocation.item.claimLimit?.partition ?? "";
      const group = byPartition.get(partitionKey) ?? {
        limit: allocation.item.claimLimit,
        quotas: [],
      };
      group.quotas.push({
        feature: allocation.item.feature,
        quota: allocation.slots,
      });
      byPartition.set(partitionKey, group);
    }

    let claimedThisPass = 0;
    for (const [partitionKey, group] of byPartition) {
      if (claimed.length >= limit) break;
      const { rows: page, partitionFull } = await claimAskGroup(
        db,
        group.quotas,
        group.limit,
        recovery,
      );
      if (partitionFull) {
        fullPartitions.add(partitionKey);
      }
      if (page[0]) await wakeClaimRecovery(page[0].deadline, db);
      const countByFeature = new Map<string, number>();
      for (const row of page) {
        touchDrainWork("ask", "", row.id);
        countByFeature.set(
          row.feature,
          (countByFeature.get(row.feature) ?? 0) + 1,
        );
      }
      for (const { feature, quota } of group.quotas) {
        if ((countByFeature.get(feature) ?? 0) < quota) {
          exhaustedFeatures.add(feature);
        }
      }
      claimed.push(...page);
      claimedThisPass += page.length;
    }

    if (claimedThisPass === 0 && !fullPartitions.size) break;
  }

  return claimed;
}

async function claimAskGroup(
  db: Database,
  requestedQuotas: readonly FeatureQuota[],
  partition: ClaimLimit | undefined,
  recovery: AskRecoveryPolicies,
): Promise<{ rows: ClaimedAsk[]; partitionFull: boolean }> {
  const allFeatures = requestedQuotas.map((entry) => entry.feature);
  let partitionFull = false;
  const rows = await withPartition<ClaimedAsk[]>(
    db,
    partition,
    [],
    async (q, available) => {
      const quotas = capFeatureQuotas(requestedQuotas, available);
      if (!quotas.length) {
        partitionFull = true;
        return [];
      }
      const quotaValues = sql.join(
        quotas.map(
          (entry, position) =>
            sql`(${entry.feature}::text, ${entry.quota}::int, ${position}::int)`,
        ),
        sql`, `,
      );
      const features = quotas.map((entry) => entry.feature);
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
    WITH quotas (feature, quota, pos) AS (VALUES ${quotaValues}),
    picked AS (
      SELECT p.id FROM quotas q
      CROSS JOIN LATERAL (
        SELECT a.id FROM "Ask" a
        WHERE a.feature = q.feature
          AND ${runnerAsk(sql`a`, features, recovery)}
          AND ${coalesceAskAvailability(sql`a`)} <= now()
          AND ${firstStartAllowed(askRoutineSql(sql`a`))}
        ORDER BY (${askRoutineSql(sql`a`)}) ASC, a."availableAt" ASC, a."createdAt" ASC
        LIMIT q.quota
        FOR UPDATE SKIP LOCKED
      ) p
    )
    UPDATE "Ask" a SET "waitCause" = CASE WHEN a."waitCause" NOT IN (${kernelWaitCause.enum.quiet_hours},${kernelWaitCause.enum.gate_contention}) THEN a."waitCause" END, "admittedAt" = CASE WHEN ${drainAdmitsOvernight()} THEN a."admittedAt"
      ELSE coalesce(a."admittedAt", now()) END, "claimToken" = gen_random_uuid(), "claimPartition" = ${partition?.partition ?? null},
      "claimDeadline" = now() + ${leaseInterval(CLAIM_LEASE_MS)}
    FROM picked WHERE a.id = picked.id
    RETURNING a.id, a."wakeVersion", a."inputHash", a.feature, a.input, a.attempts, a."claimToken" AS token, ${isoText(sql`a."claimDeadline"`)} AS deadline`);
      if (partition && result.rows.length >= available) {
        partitionFull = true;
      }
      return result.rows.map((row) => ({
        ...row,
        deadline: new Date(row.deadline),
      }));
    },
    async (q) => {
      partitionFull = true;
      return parkPartition(
        q,
        sql`feature = ANY(${textArrayParam(allFeatures)})`,
        partition,
      );
    },
  );
  return { rows, partitionFull };
}

/**
 * The next time the runner can claim Postgres work (`ScopeDirty`, `Ask`, `Drift`),
 * plus the deadline of a sent Ask's claim, whose expiry `expireAsks` settles at the
 * runner's start. Scalar SQL, also the drain's `next`.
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
          AND isfinite(d."availableAt")
          AND ${unheldScopeEligible} IS NOT NULL ${scopeClass}
        ORDER BY d."availableAt", d.seq LIMIT 1) head),
    (SELECT min(${scopeEligibleAt(sql`d`)}) FROM "ScopeDirty" d
      WHERE d."claimToken" IS NOT NULL
        AND isfinite(d."availableAt")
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
    return sql`(SELECT least(${scopes}, ${askTerm}, ${recoveryTerm})::timestamp)`;
  return sql`(
  SELECT least(
    ${scopes},
    ${askTerm},
    ${recoveryTerm},
    ${driftTerm},
    (SELECT min("claimDeadline") FROM "Ask" WHERE state = ${ASK.sent} AND "cancelledAt" IS NULL
      AND feature = ANY(${textArrayParam([...registry.asks.keys()])}))
  )::timestamp)`;
};

/**
 * Retain orphaned work for inspection without spinning the queue on
 * unclaimable rows.
 */
export async function stopUnregisteredWork(
  db: Database,
  registry: KernelRegistry,
): Promise<void> {
  const checked = lastUnregisteredCheck.get(registry) ?? 0;
  if (Date.now() - checked < UNREGISTERED_CHECK_MS) return;
  await withBackgroundStatementTimeout(db, async (tx) => {
    const q = repositoryQueries(tx);
    const unregistered = await q.execute<{
      kind: string;
      key: string;
    }>(sql`
    WITH scopes AS (
      UPDATE "ScopeDirty" SET "claimToken" = NULL, "claimDeadline" = NULL,
        "lastError" = ${UNREGISTERED_RECONCILER} || "scopeKind"
      WHERE NOT ("scopeKind" = ANY(${textArrayParam([...registry.reconcilers.keys()])})) AND attempts < ${MAX_SCOPE_ATTEMPTS}
        AND "lastError" IS DISTINCT FROM ${UNREGISTERED_RECONCILER} || "scopeKind"
        AND ${claimWork.free.sql(sql`"ScopeDirty"`)} RETURNING "scopeKind", "scopeKey", "lastError"
    ), asks AS (
      UPDATE "Ask" SET attempts = "maxAttempts", "lastError" = ${UNREGISTERED_ASK_KIND} || feature,
        "claimToken" = NULL, "claimDeadline" = NULL
      WHERE NOT (feature = ANY(${textArrayParam([...registry.asks.keys()])})) AND attempts < "maxAttempts"
        AND state IN (${ASK.queued}, ${ASK.sent}) AND ${claimWork.free.sql(sql`"Ask"`)}
    ) INSERT INTO "ScopeState" ("scopeKind", "scopeKey", version, rules, stage, "errorClass", error)
      SELECT "scopeKind", "scopeKey", 0, 'unregistered', ${"stuck"}, ${"failed"}, "lastError" FROM scopes
      ON CONFLICT ("scopeKind", "scopeKey") DO UPDATE SET stage = ${"stuck"}, "errorClass" = ${"failed"}, error = excluded.error
      RETURNING "scopeKind" AS kind, "scopeKey" AS key`);
    if (unregistered.rows.length)
      await syncWorkItemsForScopes(
        q,
        unregistered.rows,
        workItemConsumers(registry),
      );
  });
  lastUnregisteredCheck.set(registry, Date.now());
}

/** Clear funding waits on Ask rows atomically; version live holders so an older refusal cannot put them back. */
export async function releaseFundingWaits(
  db: Database,
  now = new Date(),
): Promise<number> {
  const available = sql`least(${now.toISOString()}::timestamp, now())`;
  const result = await repositoryQueries(db).execute<{ n: number }>(sql`
    WITH asks AS (
      UPDATE "Ask" SET "availableAt" = CASE WHEN "waitCause" = ${kernelWaitCause.enum.funding} THEN ${available} ELSE "availableAt" END,
        "waitCause" = CASE WHEN "waitCause" = ${kernelWaitCause.enum.funding} THEN NULL ELSE "waitCause" END,
        "wakeVersion" = "wakeVersion" + 1, "updatedAt" = ${now.toISOString()}::timestamp
      WHERE state IN (${ASK.queued}, ${ASK.sent}) AND "cancelledAt" IS NULL
        AND ("waitCause" = ${kernelWaitCause.enum.funding} OR "claimToken" IS NOT NULL)
      RETURNING id
    ) SELECT (SELECT count(*) FROM asks)::int AS n`);
  await repositoryAfterCommit(
    db,
    async () => {
      await wakeMachineryByCause({ causes: [kernelWaitCause.enum.funding] });
    },
    "release_funding_waits",
  );
  return result.rows[0]?.n ?? 0;
}

/** A matching writer can release a parked probe in Neon and HouseholdMachineryDO. */
export async function releaseParkedProbes(
  db: Database,
  causes: readonly KernelWaitCause[],
  evidence?: string,
): Promise<void> {
  let released = false;
  let admitted = false;
  for (const table of ["Ask", "ScopeDirty"] as const) {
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
  await repositoryAfterCommit(
    db,
    async () => {
      await wakeMachineryByCause({ causes, evidence });
    },
    "kernel.release-parked-probes",
  );
}

/** Short waits on Postgres work visited by this drain. Routine work keeps its class. */
export async function drainWorkState(db: Database, registry: KernelRegistry) {
  const recovery = askRecoveryPolicies(registry.asks.values());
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
      SELECT CASE WHEN ${terminalAskRecovery(sql`a`, recovery)} THEN ${terminalAskRecoveryAt(sql`a`)}
        ELSE ${coalesceAskAvailability(sql`a`)} END AS at, ${"ask"}::text AS kind, ''::text AS name, a.id::text AS key FROM "Ask" a
      WHERE (${runnerAsk(sql`a`, features, recovery)} OR ${terminalAskRecovery(sql`a`, recovery)})
        AND ${match("ask", sql`''::text`, sql`a.id::text`)}
      UNION ALL
      SELECT ${freeAt(sql`d`)}, ${"scope"}::text, d."scopeKind", d."scopeKey" FROM "ScopeDirty" d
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
