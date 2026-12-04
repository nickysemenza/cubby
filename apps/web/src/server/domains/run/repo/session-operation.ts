import type { ActorContext } from "@cubby/schemas/context";
import type { RunId } from "@cubby/schemas/identifiers";
import { sha256Hex } from "@cubby/shared/sha256";
import { eq } from "drizzle-orm";

import type { Database } from "~/server/db/database";
import { getDb } from "~/server/db/helpers/core";
import { run as runTable } from "~/server/db/schema";
import { ensureRun } from "~/server/domains/run/repo/ensure-run";
import {
  completeOperation,
  insertOperation,
  readOperation,
} from "~/server/domains/run/repo/run-operation";
import { createAppError } from "~/server/errors/app-error";
import { householdWrite } from "~/server/kernel/gate";
import { canonicalJson } from "~/server/lib/canonical-json";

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
