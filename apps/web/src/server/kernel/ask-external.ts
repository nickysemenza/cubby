import {
  askState,
  kernelWaitCause,
  type KernelWaitCause,
} from "@cubby/schemas/kernel/machinery";
import { sql } from "drizzle-orm";
import { z } from "zod";

import type { Database } from "~/server/db/database";
import { uuidArrayParam } from "~/server/db/helpers/query";
import { answer } from "~/server/db/kernel-schema";
import {
  repositoryQueries,
  repositoryTransactionDatabase,
} from "~/server/db/repository-access.boundary";
import { isoText } from "~/server/kernel/sql-time";

import { append } from "./append";
import {
  commitAnswer,
  fileAsk,
  retryRouteAfterRefusal,
  runInBatchGate,
  runnerOwned,
  settleUnavailableRoute,
  type AskWaiters,
} from "./ask-publish";
import { withdrawUnknownAsks } from "./ask-retry-publication";
import {
  claimExternalAskRow,
  ClaimLapsedError,
  RUNNER_ASK_EXECUTOR,
} from "./claim";
import type {
  AskKind,
  EvidenceRow,
  IncludedAskRoute,
  Produced,
} from "./define";
import { askEnvelope, inputHashOf } from "./envelope";
import { anyGateHeld, enterHouseholdGate, type WriteMode } from "./gate";
import { KernelContractError } from "./reads";
import { askGateLane, type KernelRegistry } from "./registry";
import { ASK, noCostAskRoute } from "./vocab";
import { wakeAfterCommit, wakeClaimRecovery } from "./wake";

/**
 * Queue an owed answer without running its producer (external executors and
 * passes). An Ask the runner produces wakes it after commit.
 */
export async function queueAsk<I, O>(
  db: Database,
  kind: AskKind<I, O>,
  input: I,
  waiters: AskWaiters = {},
  preferredId?: string,
): Promise<string> {
  const envelope = askEnvelope(kind, input);
  const inputHash = await inputHashOf(envelope);
  try {
    return (await fileAsk(db, kind, envelope, inputHash, waiters, preferredId))
      .id;
  } finally {
    // Its waiter may commit before a later statement fails.
    if (runnerOwned(kind, waiters)) await wakeAfterCommit(db);
  }
}

export type ExternalAskClaim<I> = {
  id: string;
  token: string;
  deadline: Date;
  wakeVersion: number;
  executor: string;
  input: I;
};

/** Claim external work. Replay-safe executors may replace a lapsed token; paid calls keep unknown outcomes. */
export async function claimExternalAsk<I, O>(
  db: Database,
  kind: AskKind<I, O>,
  options: {
    id: string;
    executor: string;
    leaseMs: number;
  },
): Promise<ExternalAskClaim<I> | null> {
  if (kind.produce)
    throw new KernelContractError(
      "An externally claimed Ask must not have an inline producer",
    );
  if (!options.executor || options.leaseMs <= 0)
    throw new KernelContractError(
      "An external claim needs an executor and positive lease",
    );
  const row = await claimExternalAskRow(db, kind, options);
  if (!row) return null;
  return {
    id: row.id,
    token: row.token,
    executor: options.executor,
    deadline: row.deadline,
    wakeVersion: row.wakeVersion,
    input: kind.input.parse(
      z.object({ input: z.unknown() }).parse(row.input).input,
    ),
  };
}

/** Bind a runner's existing reservation to the external receipt protocol. */
export async function activateExternalAsk(
  db: Database,
  claim: { id: string; token: string; deadline: Date },
  executor: string,
): Promise<boolean> {
  const result = await repositoryQueries(db).execute<{ id: string }>(sql`
    UPDATE "Ask" SET executor = ${executor}
    WHERE id = ${claim.id}::uuid AND "claimToken" = ${claim.token}::uuid
      AND "claimDeadline" > clock_timestamp() AND "cancelledAt" IS NULL
      AND state = ${ASK.queued} AND (executor IS NULL OR executor = ${RUNNER_ASK_EXECUTOR})
    RETURNING id`);
  return result.rows.length > 0;
}

/** Fence a producer's handoff to transport after its local preparation and admission. */
export async function markExternalAskSent(
  db: Database,
  claim: Pick<ExternalAskClaim<unknown>, "id" | "token">,
  route: IncludedAskRoute | null,
): Promise<void> {
  const includedRoute = noCostAskRoute(route);
  const result = await repositoryQueries(db).execute<{ id: string }>(sql`
    UPDATE "Ask" SET state=${ASK.sent}, "sentAt"=coalesce("sentAt",now()),
      "includedRoute"=CASE WHEN "sentAt" IS NULL OR (attempts > 0 AND "includedRoute" IS NOT NULL) THEN ${includedRoute}
        WHEN "includedRoute"=${includedRoute} THEN "includedRoute" END
    WHERE id=${claim.id}::uuid AND "claimToken"=${claim.token}::uuid
      AND executor IS NOT NULL AND "claimDeadline">clock_timestamp()
      AND "cancelledAt" IS NULL AND state IN (${ASK.queued},${ASK.sent})
      AND ("includedRoute" IS NULL OR "includedRoute" = ${includedRoute})
    RETURNING id`);
  if (!result.rows.length) {
    throw (
      (await settleUnavailableRoute(db, claim, includedRoute)) ??
      new ClaimLapsedError()
    );
  }
}

/** A heartbeat accepts an expired but unchanged device claim, matching late result adoption. */
export async function renewExternalAsk(
  db: Database,
  claim: Pick<ExternalAskClaim<unknown>, "id" | "token" | "executor">,
  leaseMs = 60_000,
): Promise<Date | null> {
  const result = await repositoryQueries(db).execute<{ deadline: string }>(sql`
    UPDATE "Ask" SET state=CASE WHEN state=${ASK.unknown} THEN ${ASK.sent} ELSE state END, "claimDeadline"=clock_timestamp()+make_interval(secs=>${leaseMs / 1000})
    WHERE id=${claim.id}::uuid AND "claimToken"=${claim.token}::uuid AND executor=${claim.executor}
      AND state IN (${ASK.queued},${ASK.sent},${ASK.unknown}) AND "cancelledAt" IS NULL
    RETURNING ${isoText(sql`"claimDeadline"`)} AS deadline`);
  const row = result.rows[0];
  if (!row) return null;
  const deadline = new Date(row.deadline);
  await wakeClaimRecovery(deadline, db);
  return deadline;
}

/** A device promises it stopped before a result; release spends no attempt. */
export async function releaseExternalAsk(
  db: Database,
  claim: Pick<ExternalAskClaim<unknown>, "id" | "token" | "executor">,
  options: {
    availableAt?: Date;
    reason?: string;
    waitCause?: KernelWaitCause;
    runnerOwned?: boolean;
    spendAttempt?: boolean;
  } = {},
): Promise<boolean> {
  const result = await repositoryQueries(db).execute<{ id: string }>(sql`
    UPDATE "Ask" SET state=${ASK.queued}, "sentAt"=NULL, "includedRoute"=${retryRouteAfterRefusal}, "claimToken"=NULL, "claimDeadline"=NULL,
      executor=CASE WHEN ${options.runnerOwned ?? false} THEN NULL ELSE executor END,
      attempts=attempts+${options.spendAttempt ? 1 : 0},
      "waitCause"=${options.waitCause ?? null},
      "lastError"=coalesce(${options.reason ?? null}, "lastError"),
      "availableAt"=${options.availableAt ? sql`${options.availableAt.toISOString()}::timestamp` : sql`now()`}
    WHERE id=${claim.id}::uuid AND "claimToken"=${claim.token}::uuid AND executor=${claim.executor}
      AND state IN (${ASK.queued},${ASK.sent},${ASK.unknown}) AND "cancelledAt" IS NULL RETURNING id`);
  return result.rows.length > 0;
}

/**
 * Make released external Asks claimable now: a deferral their executor set
 * ends early because what it waited for arrived. Funding waits keep their
 * deadline. The caller owns the commit wake.
 */
export async function bringExternalAsksForward(
  db: Database,
  ids: readonly string[],
): Promise<void> {
  if (!ids.length) return;
  await repositoryQueries(db).execute(sql`
    UPDATE "Ask" SET "availableAt" = now()
    WHERE id = ANY(${uuidArrayParam(ids)}) AND state = ${ASK.queued} AND "claimToken" IS NULL
      AND "cancelledAt" IS NULL AND "availableAt" > now()
      AND "waitCause" IS DISTINCT FROM ${kernelWaitCause.enum.funding}`);
}

/** Cancellation refuses every later claim and settlement. */
export async function cancelExternalAsk(
  db: Database,
  id: string,
): Promise<void> {
  await repositoryTransactionDatabase(db, async (tx) => {
    const { rows } = await repositoryQueries(tx).execute<{ state: string }>(sql`
      UPDATE "Ask" SET "cancelledAt" = coalesce("cancelledAt", now())
      WHERE id = ${id}::uuid RETURNING state
    `);
    if (rows.some((row) => row.state === "unknown"))
      await withdrawUnknownAsks(tx, [id], true);
  });
}

/**
 * Settle once, with the Answer and evidence in one transaction. The unchanged
 * claim may report late; a released, cancelled or superseded claim cannot.
 * Source validation runs under the same transaction before any append.
 */
export async function settleExternalAsk<I, O>(
  db: Database,
  registry: KernelRegistry,
  kind: AskKind<I, O>,
  claim: Pick<ExternalAskClaim<I>, "id" | "token" | "executor">,
  produced: Produced<O>,
  options: {
    validate(tx: Database, input: I): Promise<boolean>;
    evidence(tx: Database, output: O): Promise<readonly EvidenceRow[]>;
    runId?: string | null;
    mode?: WriteMode;
  },
): Promise<
  { status: "settled" | "replayed"; output: O } | { status: "refused" }
> {
  const mode = options.mode ?? "background";
  const execute = (): Promise<
    { status: "settled" | "replayed"; output: O } | { status: "refused" }
  > =>
    repositoryTransactionDatabase(db, async (tx) => {
      const q = repositoryQueries(tx);
      const lane = askGateLane(registry, kind);
      // The gate precedes the Ask row: commitAnswer and batch filing take the
      // gate before they touch Ask rows.
      if (!anyGateHeld(q)) {
        await enterHouseholdGate(tx, mode, undefined, lane);
      }
      const result = await q.execute<{
        inputHash: string;
        input: unknown;
        state: string;
        token: string | null;
        executor: string | null;
        cancelled: boolean;
      }>(sql`
      SELECT "inputHash",input,state,"claimToken" AS token,executor,"cancelledAt" IS NOT NULL AS cancelled FROM "Ask" WHERE id=${claim.id}::uuid AND feature=${kind.feature} FOR UPDATE`);
      const row = result.rows[0];
      if (!row) return { status: "refused" };
      const [stored] = await q
        .select()
        .from(answer)
        .where(sql`${answer.inputHash}=${row.inputHash}`);
      if (stored)
        return stored.claimToken === claim.token &&
          stored.executor === claim.executor
          ? { status: "replayed", output: kind.output.parse(stored.output) }
          : { status: "refused" };
      if (
        row.cancelled ||
        row.token !== claim.token ||
        row.executor !== claim.executor ||
        ![askState.enum.queued, askState.enum.sent, askState.enum.unknown].some(
          (state) => state === row.state,
        )
      )
        return { status: "refused" };
      const input = kind.input.parse(
        z.object({ input: z.unknown() }).parse(row.input).input,
      );
      if (!(await options.validate(tx, input))) return { status: "refused" };
      const output = kind.output.parse(produced.output);
      await append(tx, registry, await options.evidence(tx, output), {
        runId: options.runId,
      });
      await commitAnswer(
        tx,
        registry,
        kind,
        { id: claim.id, inputHash: row.inputHash },
        { ...produced, output },
        options.runId ?? null,
        mode,
      );
      await q.execute(
        sql`UPDATE "Answer" SET "claimToken"=${claim.token}::uuid,executor=${claim.executor} WHERE "inputHash"=${row.inputHash}`,
      );
      return { status: "settled", output };
    });
  return runInBatchGate(execute);
}
