/**
 * Storage for the RunOperation replay ledger. Every write to the table goes
 * through these primitives; the replay policy (lease, atomic, approval,
 * browser command) stays with its caller (`server/domains/run/repo/operation.ts` and the
 * owning writers).
 *
 * Identity is frozen for rows already written: the `(runId, operationId)`
 * key, the four states, and a fingerprint each caller computes from its own
 * input. These functions store that fingerprint verbatim; they never
 * canonicalize it and never add `kind` to the identity.
 */
import { type RunId, runEntityId } from "@cubby/schemas/identifiers";
import type { purchaseImportDebugEvent } from "@cubby/schemas/purchase-import-debug";
import { scrubErrorMessage } from "@cubby/worker-tracing/scrub-error-message";
import { and, asc, desc, eq, inArray } from "drizzle-orm";
import { z } from "zod";

import type { Database, DrizzleClient, DrizzleTransaction } from "~/server/db";
import { getDb } from "~/server/db/helpers/core";
import { run, runOperation } from "~/server/db/schema";
import { createAppError } from "~/server/errors/app-error";

type Client = DrizzleClient | DrizzleTransaction;

export type OperationKey = { runId: RunId; operationId: string };

type OperationState = "started" | "completed" | "failed";

/** The JSON a caller replays; its shape is owned by the writing site. */
type OperationResult = typeof runOperation.$inferInsert.result;

/** Called under the household gate after the scoped writer resolves its targets.
 * A failed domain mutation rolls back this reservation in its transaction. */
export async function reserveScriptTargets(
  db: Database,
  runId: RunId,
  script: { invocation: string; claim: string; deadline: number },
  targets: ReadonlySet<string>,
  maximum: number,
) {
  const q = getDb(db);
  const key = { runId, operationId: `script-targets:${script.invocation}` };
  const prior = await readOperation(q, key, { forUpdate: true });
  if (
    prior &&
    (prior.inputFingerprint !== script.claim || prior.kind !== "script_targets")
  )
    throw new Error("Script claim changed.");
  const previous = prior ? z.array(z.string()).parse(prior.result) : [];
  const result = [...new Set([...previous, ...targets])];
  if (Date.now() >= script.deadline || result.length > maximum)
    throw createAppError(
      "RUN_CONTROL_REFUSED",
      "Script target or time limit reached.",
    );
  if (prior) await setOperationResult(q, key, result);
  else
    await insertOperation(q, {
      ...key,
      kind: "script_targets",
      state: "completed",
      inputFingerprint: script.claim,
      result,
    });
}

export async function latestWorkClaim(client: Client, runId: RunId) {
  const [claim] = await client
    .select({
      id: runOperation.id,
      result: runOperation.result,
      completedAt: runOperation.completedAt,
    })
    .from(runOperation)
    .where(
      and(
        eq(runOperation.runId, runId),
        eq(runOperation.kind, "claim_next_work"),
        eq(runOperation.state, "completed"),
      ),
    )
    .orderBy(desc(runOperation.completedAt), desc(runOperation.id))
    .limit(1);
  return claim;
}

const matchesKey = (key: OperationKey) =>
  and(
    eq(runOperation.runId, key.runId),
    eq(runOperation.operationId, key.operationId),
  );

// Fence status/retirement writes without blocking child Run foreign-key checks.
async function lockOperationRun(client: Client, key: OperationKey) {
  const [scope] = await client
    .select({ retiredAt: run.retiredAt })
    .from(run)
    .where(eq(run.id, key.runId))
    .for("no key update");
  return scope?.retiredAt !== null && scope?.retiredAt !== undefined;
}

/** The recorded row for `key`; `forUpdate` locks it for the enclosing transaction. */
export async function readOperation(
  client: Client,
  key: OperationKey,
  options: { forUpdate?: boolean } = {},
) {
  const [scope] = await client
    .select({ retiredAt: run.retiredAt })
    .from(run)
    .where(eq(run.id, key.runId));
  if (scope?.retiredAt)
    throw new Error("This Run is retired; its operations are closed.");
  const query = client
    .select({
      kind: runOperation.kind,
      state: runOperation.state,
      inputFingerprint: runOperation.inputFingerprint,
      result: runOperation.result,
      error: runOperation.error,
      startedAt: runOperation.startedAt,
      completedAt: runOperation.completedAt,
      updatedAt: runOperation.updatedAt,
    })
    .from(runOperation)
    .where(matchesKey(key))
    .limit(1);
  const [row] = await (options.forUpdate ? query.for("update") : query);
  return row;
}

type OperationRow = OperationKey & {
  kind: string;
  inputFingerprint: string;
  state?: OperationState;
  result?: OperationResult;
  error?: string;
  /** The device or agent that performed the operation, when one reported it. */
  executor?: typeof runOperation.$inferInsert.executor;
};

/**
 * Record one or more new operations, `started` unless a state is given. A
 * duplicate key throws, except with `ifAbsent` (`ON CONFLICT DO NOTHING`),
 * which leaves an existing row (another attempt's outcome) untouched. Returns
 * how many rows this call inserted.
 */
export async function insertOperation(
  client: Client,
  rows: OperationRow | OperationRow[],
  options: { ifAbsent?: boolean } = {},
) {
  const list = Array.isArray(rows) ? rows : [rows];
  if (list.length === 0) return 0;
  return client.transaction(async (tx) => {
    const scopes = await tx
      .select({ retiredAt: run.retiredAt })
      .from(run)
      .where(inArray(run.id, [...new Set(list.map((row) => row.runId))]))
      .orderBy(asc(run.id))
      .for("no key update");
    if (scopes.some((scope) => scope.retiredAt !== null)) {
      if (options.ifAbsent) return 0;
      throw new Error("This Run is retired; its operations are closed.");
    }
    const insert = tx.insert(runOperation).values(
      list.map((row) => ({
        runId: row.runId,
        operationId: row.operationId,
        kind: row.kind,
        inputFingerprint: row.inputFingerprint,
        state: row.state ?? "started",
        result: row.result,
        error:
          row.error === undefined ? undefined : scrubErrorMessage(row.error),
        executor: row.executor,
        completedAt: row.state === "completed" ? new Date() : undefined,
      })),
    );
    const inserted = await (
      options.ifAbsent ? insert.onConflictDoNothing() : insert
    ).returning({ id: runOperation.id });
    return inserted.length;
  });
}

type PurchaseImportDebugEvent = z.output<typeof purchaseImportDebugEvent>;

/** The reserved kind for device diagnostics recorded on a Run's ledger. */
export const DEBUG_EVENT_KIND = "__debug_event";

/**
 * Record device debug events as completed ledger rows keyed by event id, so a
 * re-sent batch is ignored rather than duplicated. Returns how many were new.
 */
export function insertDebugEventOperations(
  client: Client,
  events: readonly PurchaseImportDebugEvent[],
) {
  return insertOperation(
    client,
    events.map((event) => ({
      runId: runEntityId.parse(event.runId),
      operationId: `${DEBUG_EVENT_KIND}:${event.id}`,
      kind: DEBUG_EVENT_KIND,
      inputFingerprint: event.id,
      state: "completed" as const,
      result: event,
      executor: event.executor ?? null,
    })),
    { ifAbsent: true },
  );
}

/**
 * Take over a `failed` or abandoned `started` row for a new attempt. A
 * compare-and-set on the state and fingerprint the caller read, so two
 * deliveries that read the same row cannot both claim it.
 */
export async function reclaimOperation(
  client: Client,
  key: OperationKey,
  input: {
    read: { state: string; inputFingerprint: string };
    inputFingerprint: string;
  },
) {
  const claimed = await client
    .update(runOperation)
    .set({
      state: "started",
      error: null,
      inputFingerprint: input.inputFingerprint,
      updatedAt: new Date(),
    })
    .where(
      and(
        matchesKey(key),
        eq(runOperation.state, input.read.state),
        eq(runOperation.inputFingerprint, input.read.inputFingerprint),
      ),
    )
    .returning({ id: runOperation.id });
  return claimed.length > 0;
}

/** Store the operation's replayable result and mark it `completed`. */
export async function completeOperation(
  client: Client,
  key: OperationKey,
  result: OperationResult,
) {
  await client.transaction(async (tx) => {
    if (await lockOperationRun(tx, key))
      throw new Error("This Run is retired; its operations are closed.");
    await tx
      .update(runOperation)
      .set({
        state: "completed",
        result,
        error: null,
        completedAt: new Date(),
        updatedAt: new Date(),
      })
      .where(matchesKey(key));
  });
}

/** Update mutable private-operation bookkeeping without changing replay identity or state. */
export async function setOperationResult(
  client: Client,
  key: OperationKey,
  result: OperationResult,
) {
  await client.transaction(async (tx) => {
    if (await lockOperationRun(tx, key))
      throw new Error("This Run is retired; its operations are closed.");
    const rows = await tx
      .update(runOperation)
      .set({ result, updatedAt: new Date() })
      .where(matchesKey(key))
      .returning({ id: runOperation.id });
    if (rows.length !== 1)
      throw new Error("Run operation result has no owning receipt");
  });
}

/** Mark the operation `failed` with a bounded diagnostic. */
export async function failOperation(
  client: Client,
  key: OperationKey,
  error: string,
) {
  await client.transaction(async (tx) => {
    if (await lockOperationRun(tx, key)) return;
    await tx
      .update(runOperation)
      .set({
        state: "failed",
        error: scrubErrorMessage(error),
        updatedAt: new Date(),
      })
      .where(matchesKey(key));
  });
}

/** Fail every operation of a Run that is still in flight. */
export async function failOperationsForRun(
  client: Client,
  runId: RunId,
  error: string,
) {
  await client
    .update(runOperation)
    .set({
      state: "failed",
      error: scrubErrorMessage(error),
      updatedAt: new Date(),
    })
    .where(
      and(eq(runOperation.runId, runId), eq(runOperation.state, "started")),
    );
}
