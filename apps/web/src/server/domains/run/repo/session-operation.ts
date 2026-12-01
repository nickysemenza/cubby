import type { ActorContext } from "@cubby/schemas/context";
import type { RunId } from "@cubby/schemas/identifiers";
import { sha256Hex } from "@cubby/shared/sha256";

import type { Database } from "~/server/db/database";
import { getDb } from "~/server/db/helpers/core";
import { ensureRun } from "~/server/domains/run/repo/ensure-run";
import {
  completeOperation,
  insertOperation,
  readOperation,
} from "~/server/domains/run/repo/run-operation";
import { createAppError } from "~/server/errors/app-error";
import { householdWrite } from "~/server/kernel/gate";
import { canonicalJson } from "~/server/lib/canonical-json";

export function sessionReceiptRun(db: Database, actor: ActorContext) {
  return ensureRun(
    db,
    { ...actor, runId: null },
    {
      purpose: "member_session",
      clientKey: `session-receipts:${actor.userId}:${actor.agentId}`,
      execution: false,
    },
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
  },
  effect: (database: Database, receiptRunId: RunId) => Promise<T>,
): Promise<T> {
  const fingerprint = await sha256Hex(
    canonicalJson(
      JSON.parse(JSON.stringify([options.operation, options.input])),
    ),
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
          name: actor.agentId!,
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
      // SAFETY: the same actor, operation and canonical input own the saved result.
      return prior.result as T;
    }
    const output = await effect(database, key.runId);
    await completeOperation(q, key, output);
    return output;
  };
  // Member writes acquire the household gate before the receipt Run lock.
  return options.external ? execute(db) : householdWrite(db, execute);
}
