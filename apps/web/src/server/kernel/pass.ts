import { kernelWaitCause } from "@cubby/schemas/kernel/machinery";
import { createLogger } from "@cubby/worker-tracing";
import { sql, type SQL } from "drizzle-orm";

import type { UnparsedError } from "~/lib/error-utils";
import { quietHoursEnd } from "~/lib/household-date";
import type { Database } from "~/server/db/database";
import { withDatabaseRequestMetrics } from "~/server/db/db-observability";
import { textArrayParam } from "~/server/db/helpers/array-param";
import {
  repositoryQueries,
  repositoryTransactionDatabase,
} from "~/server/db/repository-access.boundary";
import { reportServerError } from "~/server/errors/report-error";
import { classifyWorkFailure, stopsPage } from "~/server/kernel/failure";
import { contentionBackoff } from "~/server/kernel/pass-timing";
import {
  daylightYieldedPassCursorSql,
  memberRunIdSql,
  passRoutineSql,
  runOwnedPassRoutineSql,
} from "~/server/kernel/pass-timing";
import {
  quietHoursWaitCause,
  stallsForDaylight,
  workAdmissionQuietHoursEnd,
} from "~/server/kernel/quiet-hours";
import { isoText } from "~/server/kernel/sql-time";
/**
 * Passes (ADR 0029 section 7): one row per registered pass instance with a
 * resumable cursor under the shared claim. A pass page publishes only while
 * its claim is live; a cancelled or lapsed claim writes nothing.
 */
import { recordPassPageMetric } from "~/server/observability/analytics-engine";
import { withTrace } from "~/server/observability/tracing";

import {
  ClaimLapsedError,
  rawError,
  claimPass,
  fenceClaim,
  PASS_MEMBER_KEY,
  promotedPassCursorSql,
  renewClaim,
  settleFailure,
  type ClaimedPass,
  type ClaimTarget,
} from "./claim";
import {
  kernelSliceExpired,
  touchDrainWork,
  withPassPage,
  type PassSizing,
} from "./context";
import type { Claim, Json, Pass, PassResult } from "./define";
import { enterHouseholdGate, type WriteMode, type WriteBudget } from "./gate";
import type { KernelRegistry } from "./registry";
import { wakeAfterCommit, wakeAtDeadline } from "./wake";

const log = createLogger("kernel.pass");

const censusFloor = (cursor: SQL, ms: number) =>
  sql`(${cursor}->>'censusStartedAt')::timestamp + make_interval(secs => ${ms / 1000})`;

const restartCursor = (pass: Pass, fresh: SQL, previous: SQL) =>
  pass.resultCursorField
    ? sql`coalesce(nullif(${fresh}, 'null'::jsonb), '{}'::jsonb)
        || jsonb_build_object(${pass.resultCursorField}::text, ${previous}->${pass.resultCursorField}::text)`
    : fresh;

function touchPassDrainWork(pass: Pass, key: string, cursor: unknown) {
  const separate = pass.separateFromDrain;
  if (separate === true) return false;
  if (
    cursor &&
    typeof cursor === "object" &&
    (separate?.cursorFlags.some((flag) => flag in cursor) ||
      pass.untrackedDrainCursorFlags?.some((flag) => flag in cursor))
  )
    return false;
  touchDrainWork("pass", pass.name, key);
  return true;
}

/**
 * Start (or restart a finished) pass instance; a pending one keeps its cursor.
 * `revive` is a scheduled start: a pending instance that spent its attempts
 * gets a fresh attempt budget and keeps its cursor and last error.
 * Returns whether the instance has attempts left, including a live claim or wait.
 */
export async function startPass(
  db: Database,
  pass: Pass,
  options: {
    key?: string;
    cursor?: Json | null;
    runId?: string | null;
    availableAt?: Date;
    revive?: boolean;
    /** A member's start: run it now even when the Pass is routine. */
    memberRequested?: boolean;
  } = {},
): Promise<boolean> {
  // Database time, not the Worker's clock: a skewed clock must not park the pass.
  const at = options.availableAt
    ? sql`${options.availableAt.toISOString()}::timestamp`
    : sql`now()`;
  const finished = sql`"Pass"."doneAt" IS NOT NULL OR "Pass"."cancelledAt" IS NOT NULL`;
  const reviving = sql`${options.revive ?? false} AND "Pass".attempts >= "Pass"."maxAttempts"`;
  const keepsWait = sql`"Pass"."waitCause" = ${kernelWaitCause.enum.funding}
    OR (NOT (${finished}) AND ("Pass"."availableAt" = 'infinity'::timestamp
      OR (NOT (${reviving}) AND "Pass"."claimToken" IS NULL AND "Pass"."waitCause" IS NULL
        AND "Pass"."transientFailures" > 0 AND "Pass"."availableAt" > now())))`;
  const coalesceActive = pass.activeStart !== undefined;
  const restartNow = pass.activeStart === "restart-now";
  const member = options.memberRequested ?? false;
  const memberRestart = pass.activeStart === "restart-on-member";
  // A queued scan already covers new requests. Flag a rerun once it has started.
  const recordRestart = sql`${!memberRestart || member} AND ("Pass".attempts < "Pass"."maxAttempts" OR ${reviving})
    AND ("Pass"."claimToken" IS NOT NULL
      OR (${restartNow} AND "Pass".cursor->>'phase' = ${"draining"})
      OR "Pass".cursor ? 'restartCursor'
      ${pass.restartFloorMs ? sql`OR "Pass".cursor ? 'censusStartedAt'` : sql``})`;
  const freshAt = pass.restartFloorMs
    ? sql`greatest(excluded."availableAt", CASE WHEN "Pass"."doneAt" IS NOT NULL
        THEN ${censusFloor(sql`"Pass".cursor`, pass.restartFloorMs)} END)`
    : sql`excluded."availableAt"`;
  // The input cursor carries the promotion too, so a recorded restart keeps it.
  const input = member
    ? promotedPassCursorSql(
        sql`${JSON.stringify(options.cursor ?? null)}::jsonb`,
      )
    : sql`${JSON.stringify(options.cursor ?? null)}::jsonb`;
  const started = await repositoryQueries(db).execute<{
    automatic: boolean;
    at: string | null;
    due: boolean;
    live: boolean;
    claimable: boolean;
  }>(sql`
    INSERT INTO "Pass" (name, key, cursor, "runId", "availableAt", "admittedAt", "waitCause")
    VALUES (${pass.name}, ${options.key ?? "default"}, ${input},
      ${options.runId ?? null}::uuid, ${at}, CASE WHEN ${member || !!pass.continuation} THEN now() END,
      ${quietHoursWaitCause(at, sql`NOT ${member || !!pass.continuation} AND NOT ${memberRunIdSql(sql`${options.runId ?? null}::uuid`)}`)})
    ON CONFLICT (name, key) DO UPDATE SET
      "admittedAt" = CASE WHEN ${finished} OR (${reviving}) THEN excluded."admittedAt" ELSE coalesce("Pass"."admittedAt", excluded."admittedAt") END,
      cursor = ${member ? sql`(SELECT ${promotedPassCursorSql(sql`kept`)} FROM (SELECT ` : sql``}CASE WHEN "Pass"."doneAt" IS NOT NULL OR "Pass"."cancelledAt" IS NOT NULL
        THEN ${restartCursor(pass, sql`excluded.cursor`, sql`"Pass".cursor`)}
        ELSE ${
          pass.activeStart !== undefined
            ? sql`CASE WHEN ${restartNow} AND "Pass"."claimToken" IS NULL
                     AND "Pass".cursor->>'phase' = ${"draining"} THEN excluded.cursor
            WHEN ${memberRestart && member} AND "Pass"."claimToken" IS NULL
              THEN coalesce(nullif("Pass".cursor, 'null'::jsonb), '{}'::jsonb) || excluded.cursor
            WHEN ${recordRestart}
            THEN coalesce(nullif("Pass".cursor, 'null'::jsonb), '{}'::jsonb)
              || jsonb_build_object(${"restartCursor"}::text, excluded.cursor)
            ELSE "Pass".cursor END`
            : sql`"Pass".cursor`
        } END${member ? sql` AS kept) promoted)` : sql``},
      attempts = CASE WHEN ${finished} OR (${reviving}) THEN 0 ELSE "Pass".attempts END,
      "transientFailures" = CASE WHEN ${finished} OR (${reviving}) THEN 0 ELSE "Pass"."transientFailures" END,
      "claimToken" = CASE WHEN "Pass"."doneAt" IS NOT NULL OR "Pass"."cancelledAt" IS NOT NULL
        THEN NULL ELSE "Pass"."claimToken" END,
      "claimDeadline" = CASE WHEN "Pass"."doneAt" IS NOT NULL OR "Pass"."cancelledAt" IS NOT NULL
        THEN NULL ELSE "Pass"."claimDeadline" END,
      "waitCause" = CASE WHEN "Pass"."doneAt" IS NOT NULL OR "Pass"."cancelledAt" IS NOT NULL
        THEN excluded."waitCause" WHEN "Pass"."waitCause" = ${kernelWaitCause.enum.quiet_hours} OR "Pass"."waitCause" IS NULL THEN CASE WHEN "Pass"."admittedAt" IS NULL THEN excluded."waitCause" END ELSE "Pass"."waitCause" END,
      "lastError" = CASE WHEN "Pass"."doneAt" IS NOT NULL OR "Pass"."cancelledAt" IS NOT NULL
        THEN NULL ELSE "Pass"."lastError" END,
      "runId" = coalesce(excluded."runId", "Pass"."runId"),
      "doneAt" = NULL, "cancelledAt" = NULL,
      "availableAt" = CASE WHEN ${coalesceActive} AND (${finished}) THEN ${freshAt} WHEN ${restartNow} AND "Pass"."claimToken" IS NULL THEN least("Pass"."availableAt", now())
      WHEN (${coalesceActive} AND NOT (${reviving})) OR (${keepsWait}) THEN "Pass"."availableAt" ELSE least("Pass"."availableAt", excluded."availableAt") END,
      "wakeVersion" = CASE WHEN NOT (${finished}) AND (${coalesceActive} OR (${keepsWait})) THEN "Pass"."wakeVersion" ELSE "Pass"."wakeVersion" + 1 END, "updatedAt" = now()
    RETURNING ${passRoutineSql(sql`"Pass"`)} AS automatic, ${isoText(sql`"availableAt"`)} AS at, "availableAt" <= now() AS due,
      attempts < "maxAttempts" AS live,
      attempts < "maxAttempts" AND isfinite("availableAt")
        AND (NOT ${coalesceActive} OR "claimToken" IS NULL
        OR "claimDeadline" <= now()) AS claimable`);
  const row = started.rows[0];
  if (row?.live)
    touchPassDrainWork(pass, options.key ?? "default", options.cursor);
  // A pending Pass that spent its attempts keeps them until a member retries
  // it or a scheduled start revives it, so no runner can claim it and no wake
  // is owed. One revival per scheduled start bounds a Pass that always fails.
  if (!row?.claimable) return row?.live ?? false;
  // A future start owns its deadline; an immediate wake would find nothing due.
  if (row.due) await wakeAfterCommit(db, { routine: row.automatic });
  else if (row.at)
    await wakeAtDeadline(db, new Date(row.at), "kernel.pass-start", {
      routine: row.automatic,
    });
  return row.live;
}

// Leave room for one 22 s database transaction and fenced settlement.
const passPageHasTime = (claim: Pick<Claim, "deadline">) =>
  claim.deadline.getTime() - Date.now() > 30_000;

export class PassPageBudgetError extends Error {}

export function checkPassPageTime(claim?: Pick<Claim, "deadline">): void {
  if (!claim) return;
  if (claim.deadline.getTime() <= Date.now()) throw new ClaimLapsedError();
  if (!passPageHasTime(claim))
    throw new PassPageBudgetError("Pass page reached its transaction deadline");
}

/** Keep claim loss and retryable contention out of the per-item error path. */
export function rethrowPassPageControl(error: UnparsedError): void {
  const failure = classifyWorkFailure(error);
  if (
    error instanceof PassPageBudgetError ||
    stopsPage(failure) ||
    failure.kind === "transient"
  )
    throw error;
}

export type PassPageTransaction = <T>(
  work: (tx: Database) => Promise<T>,
) => Promise<T>;

/** Cap statements. Supply a transaction cap only before another owner arms the timer. */
export async function limitPassPageTransaction(
  tx: Database,
  statementMs: number,
  transactionMs?: number,
): Promise<void> {
  await repositoryQueries(tx).execute(sql`
    SELECT
      set_config('statement_timeout', lim.statement::text, true),
      set_config('lock_timeout', least(lim.lock, greatest(1, lim.statement / 2))::text, true)
      ${
        transactionMs === undefined
          ? sql``
          : sql`, set_config('transaction_timeout',
        least((SELECT nullif(setting::int, 0) FROM pg_settings WHERE name = 'transaction_timeout'), ${transactionMs})::text, true)`
      }
    FROM (SELECT
      least((SELECT nullif(setting::int, 0) FROM pg_settings WHERE name = 'statement_timeout'), ${statementMs}) AS statement,
      least((SELECT nullif(setting::int, 0) FROM pg_settings WHERE name = 'lock_timeout'), 500) AS lock
    ) lim`);
}

/** Bound DB-only work, including the gap between a Worker dying and its lease lapsing. */
export function withPassPageTransaction<T>(
  db: Database,
  work: (tx: Database) => Promise<T>,
  claim?: Pick<Claim, "deadline">,
  statementMs = 20_000,
  transactionMs = 22_000,
): Promise<T> {
  checkPassPageTime(claim);
  return repositoryTransactionDatabase(db, async (tx) => {
    checkPassPageTime(claim);
    await limitPassPageTransaction(tx, statementMs, transactionMs);
    return work(tx);
  });
}

/**
 * Fenced output publication takes the gate before the Pass row and any work.
 * A page that only settles its Pass row fences the claim without the gate.
 */
export function fencedPublication<T>(
  db: Database,
  target: Extract<ClaimTarget, { table: "Pass" }>,
  token: string,
  work: (tx: Database) => Promise<T>,
  mode: WriteMode = "member",
  budget?: WriteBudget,
): Promise<T> {
  return repositoryTransactionDatabase(db, async (tx) => {
    await enterHouseholdGate(tx, mode, budget);
    await fenceClaim(repositoryQueries(tx), target, token);
    return work(tx);
  });
}

function passClaim(
  db: Database,
  claimed: ClaimedPass,
  budget: WriteBudget,
  startAfterSlice?: boolean,
): Claim {
  const target = {
    table: "Pass" as const,
    name: claimed.name,
    key: claimed.key,
  };
  const controller = new AbortController();
  return {
    token: claimed.token,
    workClass: claimed.routine ? "routine" : "immediate",
    deadline: claimed.deadline,
    retryingExhausted: claimed.retryingExhausted,
    startAfterSlice,
    signal: controller.signal,
    async renew() {
      const held = await renewClaim(
        repositoryQueries(db),
        target,
        claimed.token,
      );
      if (!held) controller.abort(new ClaimLapsedError());
      return held;
    },
    fence: (tx) => fenceClaim(repositoryQueries(tx), target, claimed.token),
    fenced: (work) =>
      fencedPublication(db, target, claimed.token, work, "queued", budget),
    async checkpoint(tx, cursor) {
      const next = sql`${JSON.stringify(cursor)}::jsonb`;
      await repositoryQueries(tx).execute(sql`
        UPDATE "Pass" SET cursor = CASE WHEN jsonb_typeof(${next}) = 'object'
          THEN ${next} || coalesce((SELECT jsonb_object_agg(kept.key, kept.value)
            FROM jsonb_each(CASE WHEN jsonb_typeof(cursor) = 'object' THEN cursor ELSE '{}'::jsonb END) kept
            WHERE kept.key = ANY(${textArrayParam(KERNEL_CURSOR_KEYS)})), '{}'::jsonb)
          ELSE ${next} END,
          "updatedAt" = now()
        WHERE name = ${claimed.name} AND key = ${claimed.key} AND "claimToken" = ${claimed.token}::uuid`);
    },
  };
}

/** Cursor keys the kernel owns beside a Pass's own position. */
const KERNEL_CURSOR_KEYS = [
  PASS_MEMBER_KEY,
  "restartCursor",
  "censusStartedAt",
];

async function publishPassPage<T>(
  result: PassResult,
  publish: () => Promise<T>,
): Promise<T> {
  try {
    return await publish();
  } catch (error) {
    if (classifyWorkFailure(error).kind === "transient")
      await result.onPublicationRetry?.(error);
    throw error;
  }
}

/**
 * Run pages of one claim until a page finishes, waits or skips items, the
 * claim nears its transaction deadline. Each
 * page but the last publishes with its cursor in its own fenced transaction;
 * the kernel settles the last as for any page. Bulk Passes use it so a claim
 * is not one page per runner round.
 */
export async function runClaimedPages(
  claim: Claim,
  cursor: Json | null,
  page: (cursor: Json | null) => Promise<PassResult>,
): Promise<PassResult> {
  let result = await page(cursor);
  while (
    claim.checkpoint &&
    !result.done &&
    !result.waitForDaylight &&
    result.availableAt === undefined &&
    !result.itemError &&
    passPageHasTime(claim) &&
    !kernelSliceExpired()
  ) {
    const settled = result;
    await publishPassPage(settled, () =>
      claim.fenced(async (tx) => {
        await settled.publish?.(tx);
        await claim.checkpoint!(tx, settled.cursor);
      }),
    );
    if (!passPageHasTime(claim) || kernelSliceExpired())
      return { cursor: settled.cursor, done: false };
    result = await page(settled.cursor);
  }
  return result;
}

/** Claim and run one due pass page; false when none was due. */
export async function runOnePass(
  db: Database,
  registry: KernelRegistry,
  onPage?: (name: string, trackedByDrain: boolean) => void,
  options?: { startAfterSlice?: boolean },
): Promise<boolean> {
  return withTrace("kernel.pass.page", (span) =>
    withDatabaseRequestMetrics(span, async () => {
      const claimed = await claimPass(db, [...registry.passes.values()]);
      span.setAttribute("kernel.pass.claimed", claimed !== null);
      if (!claimed) return false;
      span.setAttribute("kernel.pass.name", claimed.name);
      const pass = registry.passes.get(claimed.name)!;
      const trackedByDrain = touchPassDrainWork(
        pass,
        claimed.key,
        claimed.cursor,
      );
      onPage?.(claimed.name, trackedByDrain);
      const target = {
        table: "Pass" as const,
        name: claimed.name,
        key: claimed.key,
      };
      const budget = !claimed.routine || pass.atomicWrites ? "atomic" : "page";
      const sizing: PassSizing = { canShrink: false, writeBudget: budget };
      const claim = passClaim(db, claimed, budget, options?.startAfterSlice);
      // SAFETY: the cursor column holds the JSON the Pass last returned.
      const cursor = claimed.cursor as Json | null;
      const startedAt = performance.now();
      let outcome: "ok" | "error" | "waiting" = "error";
      let settledWaitCause: string | null = null;
      let noProgress = false;
      let wait:
        | { at: string | null; wait: boolean; routine: boolean }
        | undefined;
      try {
        const result = await withPassPage(
          claim.workClass === "routine",
          claimed.transientFailures,
          () => pass.run(db, cursor, claim),
          sizing,
        );
        span.setAttribute("kernel.pass.result_done", result.done);
        const itemError = result.itemError ? rawError(result.itemError) : null;
        const morning = workAdmissionQuietHoursEnd();
        const yieldedToDaylight =
          !result.done &&
          morning !== null &&
          stallsForDaylight(result.waitCause, result.waitForDaylight);
        const restartPending =
          pass.activeStart !== undefined
            ? sql`coalesce(cursor ? ${"restartCursor"}, false)`
            : sql`false`;
        const restart = sql`${result.done || pass.activeStart === "restart-now"} AND (${restartPending})`;
        // A member's promotion lasts until the cycle ends: completion, a
        // restart, a quiet-hours stall yield, or a scheduled recheck with no wait behind it.
        const keepsPromotion =
          !result.done &&
          !result.waitForDaylight &&
          !yieldedToDaylight &&
          (result.availableAt === undefined ||
            result.availableAt === null ||
            result.waitCause !== undefined ||
            result.availableAt.getTime() <= Date.now());
        const floor = pass.restartFloorMs;
        const restartAt = floor
          ? sql`greatest(now(), ${censusFloor(sql`cursor`, floor)})`
          : sql`now()`;
        const settle = (tx: Database) => {
          const parked = !result.done && result.availableAt === null;
          const baseNextAt = result.availableAt
            ? sql`greatest(${result.availableAt.toISOString()}::timestamp, ${result.waitCause === "provider_capacity" ? sql`now() + ${contentionBackoff(sql`"Pass"`)}` : sql`'-infinity'::timestamp`})`
            : sql`now()`;
          const nextAt = parked
            ? sql`'infinity'::timestamp`
            : yieldedToDaylight && morning
              ? sql`greatest(${baseNextAt}, ${morning.toISOString()}::timestamp)`
              : baseNextAt;
          // Publication can update the cursor with the outcome of a page write.
          const resultCursor = sql`${JSON.stringify(result.cursor)}::jsonb`;
          const nextCursor = floor
            ? sql`coalesce(nullif(${resultCursor}, 'null'::jsonb), '{}'::jsonb)
                || jsonb_build_object('censusStartedAt', cursor->'censusStartedAt')`
            : resultCursor;
          const checkpoint =
            pass.activeStart !== undefined
              ? sql`CASE
                WHEN ${restart} THEN ${restartCursor(pass, sql`cursor->${"restartCursor"}`, resultCursor)}
                WHEN ${restartPending} THEN
                  coalesce(nullif(${nextCursor}, 'null'::jsonb), '{}'::jsonb)
                  || jsonb_build_object(${"restartCursor"}::text, cursor->${"restartCursor"})
                ELSE ${nextCursor} END`
              : nextCursor;
          const settledCursor = yieldedToDaylight
            ? sql`CASE WHEN NOT (${restart}) THEN ${daylightYieldedPassCursorSql(checkpoint)} ELSE ${checkpoint} END`
            : sql`CASE WHEN ${keepsPromotion} AND coalesce(cursor ? ${PASS_MEMBER_KEY}, false) AND NOT (${restart})
              THEN coalesce(nullif(${checkpoint}, 'null'::jsonb), '{}'::jsonb)
                || jsonb_build_object(${PASS_MEMBER_KEY}::text, cursor->${PASS_MEMBER_KEY})
              ELSE ${checkpoint} END`;
          return repositoryQueries(tx).execute<{
            at: string | null;
            wait: boolean;
            routine: boolean;
          }>(sql`
        UPDATE "Pass" SET cursor = CASE WHEN "wakeVersion" = ${claimed.wakeVersion} THEN ${settledCursor} ELSE cursor END,
          "doneAt" = CASE WHEN "wakeVersion" = ${claimed.wakeVersion} AND ${result.done} AND NOT (${restartPending}) THEN now() ELSE NULL END,
          "availableAt" = CASE WHEN "wakeVersion" = ${claimed.wakeVersion} THEN CASE WHEN ${restart} THEN ${restartAt} ELSE ${nextAt} END ELSE CASE WHEN "waitCause" = ${kernelWaitCause.enum.funding} THEN "availableAt" ELSE least("availableAt", now()) END END,
          "admittedAt" = CASE WHEN ${(result.waitCause === "in_flight" && pass.activeStart !== "restart-now") || result.waitForDaylight === true || yieldedToDaylight} OR "wakeVersion" = ${claimed.wakeVersion} AND (${result.done} OR ${restart} OR ${result.waitCause === "sweep_turn"}) THEN NULL ELSE "admittedAt" END,
          attempts = CASE WHEN ${parked} THEN attempts ELSE 0 END,
          "transientFailures" = 0,
          "claimToken" = NULL, "claimDeadline" = NULL,
          "waitCause" = CASE WHEN "wakeVersion" = ${claimed.wakeVersion} THEN ${result.done || result.waitCause || yieldedToDaylight ? sql`${result.done ? null : (result.waitCause ?? kernelWaitCause.enum.quiet_hours)}::text` : quietHoursWaitCause(nextAt, sql`(${result.waitForDaylight === true} OR "admittedAt" IS NULL) AND ${runOwnedPassRoutineSql(sql`"Pass"`)}`)} ELSE CASE WHEN "waitCause" = ${kernelWaitCause.enum.funding} THEN "waitCause" END END, "lastError" = ${itemError}, "updatedAt" = now()
          ${
            result.durationSample
              ? sql`, "durationHistory" = (
            SELECT jsonb_agg(sample ORDER BY ordinal)
            FROM jsonb_array_elements("durationHistory" || ${JSON.stringify([result.durationSample])}::jsonb)
              WITH ORDINALITY recent(sample, ordinal)
            WHERE ordinal > jsonb_array_length("durationHistory") - 11
          )`
              : sql``
          }
        WHERE name = ${claimed.name} AND key = ${claimed.key}
        RETURNING ${isoText(sql`"availableAt"`)} AS at, "doneAt" IS NULL AND "availableAt" > now()
          AND isfinite("availableAt") AS wait, ${yieldedToDaylight || result.waitCause === "in_flight" ? passRoutineSql(sql`"Pass"`) : sql`false`} AS routine`);
        };
        const publishPage = result.publish;
        const publish =
          publishPage &&
          ((tx: Database) =>
            withPassPage(
              claim.workClass === "routine",
              claimed.transientFailures,
              () => publishPage(tx),
              sizing,
            ));
        const published = await publishPassPage(result, () =>
          publish && result.availableAt !== null
            ? claim.fenced(async (tx) => {
                await publish(tx);
                return settle(tx);
              })
            : repositoryTransactionDatabase(db, async (tx) => {
                // Register a dependency under the gate before locking the Pass.
                // Settlement locks the same dependency before waking the Pass.
                if (publish) {
                  await enterHouseholdGate(tx, "queued", budget);
                  await publish(tx);
                }
                await claim.fence(tx);
                return settle(tx);
              }),
        );
        wait = published.rows[0];
        outcome = itemError
          ? "error"
          : result.waitCause || result.waitForDaylight
            ? "waiting"
            : "ok";
        settledWaitCause = result.done
          ? null
          : (result.waitCause ??
            (result.waitForDaylight ? kernelWaitCause.enum.quiet_hours : null));
        noProgress = outcome === "waiting";
        if (itemError) {
          span.setError("Pass page skipped items");
          reportServerError(result.itemError, {
            operation: claimed.name,
            stage: "page-items",
          });
          log.warn("Pass page skipped items", {
            pass: claimed.name,
            error: itemError,
          });
        }
      } catch (error) {
        span.setError("Pass page failed");
        const settle = (tx: Database) =>
          settleFailure(
            repositoryQueries(tx),
            target,
            claimed.token,
            claimed.attempts,
            error,
            claimed.wakeVersion,
            sizing.canShrink,
            pass.retryExhausted,
          );
        if (pass.afterFailure) {
          await repositoryTransactionDatabase(db, async (tx) => {
            const failure = await settle(tx);
            if (failure.kind !== "interrupted")
              await pass.afterFailure?.(tx, cursor);
          });
        } else await settle(db);
        const failure = classifyWorkFailure(error);
        if (failure.kind === "deferred" || failure.kind === "paused") {
          outcome = "waiting";
          noProgress = true;
          settledWaitCause =
            failure.kind === "deferred"
              ? (failure.probe ??
                (failure.reason === "ai_funding_window"
                  ? kernelWaitCause.enum.funding
                  : failure.reason))
              : kernelWaitCause.enum.provider_capacity;
        }
      } finally {
        recordPassPageMetric({
          name: claimed.name,
          outcome,
          durationMs: performance.now() - startedAt,
          waitCause: settledWaitCause,
          quietHours: quietHoursEnd() !== null,
          noProgress,
        });
      }
      // The page's wait is a deadline it set; a delivery's own offer also covers it.
      if (wait?.wait && wait.at) {
        await wakeAtDeadline(db, new Date(wait.at), "kernel.pass-wait", {
          routine: wait.routine,
        });
      }
      return true;
    }),
  );
}
