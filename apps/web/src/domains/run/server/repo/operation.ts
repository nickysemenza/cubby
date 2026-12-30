import { type RunId, runEntityId } from "@cubby/schemas/identifiers";
import { sha256Hex } from "@cubby/schemas/values/sha256";
import type { z } from "zod";

import {
  claimOperation,
  completeOperation,
  failOperation,
  insertOperation,
  readOperation,
  reclaimOperation,
} from "~/domains/run/server/repo/run-operation";
import type { Database } from "~/server/db";
import { getDb } from "~/server/db/helpers/core";
import { repositoryTransactionDatabase } from "~/server/db/repository-access.boundary";
import { createAppError } from "~/server/errors/app-error";
import {
  canRetryGateRefusal,
  withDatabaseWriteOutcome,
} from "~/server/errors/db-errors";

/** A `started` row younger than this belongs to a live attempt. */
const LEASE_MS = 5 * 60_000;

const replayConflictError = () =>
  createAppError(
    "RUN_OPERATION_REPLAY_CONFLICT",
    "Operation id was replayed with different input. Reuse it only for the exact original request, or choose a new operation id for a changed request.",
  );

/**
 * The leased replay policy for agent tools whose work runs outside the ledger
 * row's transaction. A completed operation returns its original result even
 * after the run becomes terminal. A concurrent delivery sees `started` and
 * retries later; a `started` row older than the lease is a crashed attempt
 * and is reclaimed. External writers retain their own source claims for the
 * crash window between their commit and this completion write.
 *
 * The fingerprint is `sha256Hex(JSON.stringify(payload))` — the caller's key
 * order is part of the identity of rows already stored.
 */
export async function executeLeasedOperation<T extends object | null>(
  db: Database,
  input: {
    runId: string;
    operationId: string;
    kind: string;
    payload: unknown;
    /**
     * Single-transaction writers can take over a failed row only after checking
     * their business receipt. A failed completion write can follow a real commit.
     */
    retryFailedWithChangedInput?: () => Promise<boolean>;
  },
  work: (attempt: { exactRetry: boolean }) => Promise<T>,
): Promise<T> {
  const key = {
    runId: runEntityId.parse(input.runId),
    operationId: input.operationId,
  };
  const fingerprint = await sha256Hex(JSON.stringify(input.payload));
  const database = getDb(db);
  let leaseUpdatedAt = await claimOperation(database, {
    ...key,
    kind: input.kind,
    inputFingerprint: fingerprint,
  });
  let exactRetry = false;
  if (!leaseUpdatedAt) {
    const recorded = await readOperation(database, key);
    const takesOverFailed =
      recorded?.state === "failed" &&
      recorded.kind === input.kind &&
      recorded.inputFingerprint !== fingerprint &&
      (await input.retryFailedWithChangedInput?.()) === true;
    if (
      !recorded ||
      recorded.kind !== input.kind ||
      (recorded.inputFingerprint !== fingerprint && !takesOverFailed)
    )
      throw replayConflictError();
    exactRetry = recorded.inputFingerprint === fingerprint;
    if (recorded.state === "completed") {
      // SAFETY: the unique operation row is written only by this generic call
      // with the same kind and fingerprint, so its completed JSON has work's T shape.
      return recorded.result as T;
    }
    if (
      recorded.state === "started" &&
      Date.now() - recorded.updatedAt.getTime() < LEASE_MS
    )
      throw new Error("Import operation is already in progress");
    const reclaimedAt = await reclaimOperation(database, key, {
      read: recorded,
      inputFingerprint: fingerprint,
    });
    if (!reclaimedAt)
      throw new Error("Import operation is already in progress");
    leaseUpdatedAt = reclaimedAt;
  }
  const recordFailureAndRethrow = async (
    originalError: unknown,
  ): Promise<never> => {
    try {
      await failOperation(
        database,
        key,
        originalError instanceof Error ? originalError.message : "unknown",
        undefined,
        fingerprint,
        leaseUpdatedAt,
      );
    } catch (failError) {
      throw new AggregateError(
        [originalError, failError],
        originalError instanceof Error
          ? `${originalError.message} (and failed to record operation failure)`
          : "Operation failed (and failed to record operation failure)",
        { cause: failError },
      );
    }
    throw originalError;
  };
  let result: T;
  try {
    result = await work({ exactRetry });
  } catch (error) {
    return recordFailureAndRethrow(error);
  }
  let completed: boolean;
  try {
    completed = await completeOperation(
      database,
      key,
      result,
      fingerprint,
      leaseUpdatedAt,
    );
  } catch (error) {
    return recordFailureAndRethrow(error);
  }
  if (!completed)
    throw new Error("Import operation lease was reclaimed by another attempt");
  return result;
}

type LedgerClient = Parameters<typeof readOperation>[0];
type RecordedResult = Parameters<typeof completeOperation>[2];

/** How an atomic operation's work records itself inside its own transaction. */
export type AtomicOperationLedger = {
  /**
   * The recorded result, parsed by the site's output schema, when this
   * operation id already ran; else `undefined`. A different fingerprint is a
   * conflict, and a row that never completed (a `failed` commit) is
   * uncertain: neither is retried.
   */
  replay<R>(
    client: LedgerClient,
    schema: z.ZodType<R>,
    options?: { forUpdate?: boolean },
  ): Promise<R | undefined>;
  /** Claim the operation `started` ahead of the business writes that follow. */
  start(client: LedgerClient): Promise<void>;
  /** Record the replayable result: completes a started row, else inserts it completed. */
  complete(client: LedgerClient, result: RecordedResult): Promise<void>;
};

/**
 * The atomic replay policy for writers whose ledger row commits or rolls back
 * with their business writes: purchase prepare and commit. A completed operation
 * replays its recorded result; any other row under the id throws, because an
 * attempt that did not complete has an unknown outcome.
 *
 * Each site keeps its own transaction, lock order, and the points where it
 * calls `replay`, `start`, and `complete`. The fingerprint is
 * `sha256Hex(JSON.stringify(payload))`: the object each site passes, and its
 * key order, are the identity of rows already stored. With `recordFailure`,
 * an error after rollback (which took the transaction's own row with it) is
 * recorded `failed` on a fresh connection, never over another attempt's row.
 */
export async function executeAtomicOperation<T>(
  db: Database,
  operation: {
    runId: RunId;
    operationId: string;
    kind: string;
    payload: unknown;
    /** Names the operation in the uncertain-outcome error ("Commit"). */
    subject: string;
    recordFailure?: true | ((tx: Database) => Promise<void>);
    /** Retain a rejected research proposal outside its rolled-back transaction. */
    retainAttempt?: boolean;
  },
  work: (ledger: AtomicOperationLedger) => Promise<T>,
): Promise<T> {
  const key = { runId: operation.runId, operationId: operation.operationId };
  const row = {
    ...key,
    kind: operation.kind,
    inputFingerprint: await sha256Hex(JSON.stringify(operation.payload)),
  };
  let started = false;
  const ledger: AtomicOperationLedger = {
    async replay(client, schema, options) {
      const recorded = await readOperation(client, key, options);
      if (!recorded) return undefined;
      if (
        recorded.kind !== row.kind ||
        recorded.inputFingerprint !== row.inputFingerprint
      )
        throw replayConflictError();
      if (recorded.state !== "completed")
        throw createAppError(
          "RUN_OPERATION_OUTCOME_UNCERTAIN",
          `${operation.subject} outcome is uncertain; inspect operation status`,
        );
      return schema.parse(recorded.result);
    },
    async start(client) {
      await insertOperation(client, row);
      started = true;
    },
    async complete(client, result) {
      if (started) await completeOperation(client, key, result);
      else
        await insertOperation(client, { ...row, state: "completed", result });
    },
  };
  return withDatabaseWriteOutcome(async () => {
    if (!operation.recordFailure) return work(ledger);
    try {
      return await work(ledger);
    } catch (error) {
      if (!started && canRetryGateRefusal(error)) throw error;
      const persistFailure = async (tx: Database) => {
        const recorded = await insertOperation(
          getDb(tx),
          {
            ...row,
            state: "failed",
            error: error instanceof Error ? error.message : "unknown",
            result: operation.retainAttempt
              ? { attempt: operation.payload }
              : undefined,
          },
          { ifAbsent: true },
        );
        if (recorded && typeof operation.recordFailure === "function")
          await operation.recordFailure(tx);
      };
      if (typeof operation.recordFailure === "function")
        await repositoryTransactionDatabase(db, persistFailure);
      else await persistFailure(db);
      throw error;
    }
  });
}
