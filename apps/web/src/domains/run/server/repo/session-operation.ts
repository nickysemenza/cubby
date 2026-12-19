import type { ActorContext } from "@cubby/schemas/context";
import type { RunId } from "@cubby/schemas/identifiers";
import { sha256Hex } from "@cubby/schemas/values/sha256";
import { eq } from "drizzle-orm";

import { ensureRun } from "~/domains/run/server/repo/ensure-run";
import {
  completeOperation,
  insertOperation,
  readOperation,
} from "~/domains/run/server/repo/run-operation";
import type { Database } from "~/server/db/database";
import { getDb, withTransactionDatabase } from "~/server/db/helpers/core";
import { run as runTable } from "~/server/db/schema";
import { createAppError } from "~/server/errors/app-error";
import { canonicalJson } from "~/server/lib/canonical-json";
import { jsonWire } from "~/server/lib/json-wire";

const receiptScopeOf = (actor: ActorContext) => actor.agentId ?? "member";

/**
 * The credential's receipt Run. An existing one is only read: `ensureRun`'s
 * keyed touch row-locks it, which serialized every keyed write of the session.
 */
export async function sessionReceiptRun(
  db: Database,
  actor: ActorContext,
): Promise<RunId> {
  const clientKey = `session-receipts:${actor.userId}:${receiptScopeOf(actor)}`;
  const [existing] = await getDb(db)
    .select({ id: runTable.id })
    .from(runTable)
    .where(eq(runTable.clientKey, clientKey))
    .limit(1);
  if (existing) return existing.id;
  return ensureRun(
    db,
    { ...actor, runId: null },
    { purpose: "member_session", clientKey, execution: false },
  );
}

/** Share one ledger for a member credential. Its operation keys are independent of transport. */
export async function recordSessionOperation<T>(
  db: Database,
  actor: ActorContext,
  options: {
    operation: string;
    operationId: string;
    input: unknown;
    external: boolean;
    /** Invoked when a completed prior receipt is returned instead of executing `effect`. */
    onReplay?: () => void;
  },
  effect: (database: Database, receiptRunId: RunId) => Promise<T>,
): Promise<T> {
  const fingerprint = await sha256Hex(
    canonicalJson(jsonWire([options.operation, options.input])),
  );
  const key = {
    runId: await sessionReceiptRun(db, actor),
    operationId: options.operationId,
  };
  const execute = async (database: Database) => {
    const q = getDb(database);
    const inserted = await insertOperation(
      q,
      {
        ...key,
        kind: options.operation,
        inputFingerprint: fingerprint,
        executor: {
          kind: "cloud",
          name: receiptScopeOf(actor),
          platform: "cloud",
          deviceId: null,
          osVersion: null,
          appVersion: null,
        },
      },
      { ifAbsent: true },
    );
    if (!inserted) {
      const prior = await readOperation(q, key);
      if (
        prior?.inputFingerprint !== fingerprint ||
        prior.kind !== options.operation
      )
        throw createAppError(
          "RUN_OPERATION_REPLAY_CONFLICT",
          "This operation id already names a different request.",
        );
      if (prior.state !== "completed")
        throw createAppError(
          "RUN_OPERATION_OUTCOME_UNCERTAIN",
          "Read back the first operation before retrying.",
        );
      options.onReplay?.();
      // SAFETY: the same actor, operation and canonical input own the saved result.
      return prior.result as T;
    }
    const output = await effect(database, key.runId);
    if (options.external) {
      try {
        await completeOperation(q, key, output);
      } catch (cause) {
        throw createAppError(
          "RUN_OPERATION_OUTCOME_UNCERTAIN",
          "Read back the first operation before retrying.",
          { cause },
        );
      }
    } else {
      await completeOperation(q, key, output);
    }
    return output;
  };
  return options.external ? execute(db) : withTransactionDatabase(db, execute);
}
