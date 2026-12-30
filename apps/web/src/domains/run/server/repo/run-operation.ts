/**
 * Storage for the RunOperation replay ledger. Every write to the table goes
 * through these primitives; the replay policy (lease, atomic, approval,
 * browser command) stays with its caller (`domains/run/server/repo/operation.ts` and the
 * owning writers).
 *
 * Identity is frozen for rows already written: the `(runId, operationId)`
 * key, the operation states, and a fingerprint each caller computes from its own
 * input. These functions store that fingerprint verbatim; they never
 * canonicalize it and never add `kind` to the identity.
 */
import { type RunId, runEntityId } from "@cubby/schemas/identifiers";
import type { purchaseImportDebugEvent } from "@cubby/schemas/purchase-import-debug";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { z } from "zod";

import type { DrizzleClient, DrizzleTransaction } from "~/server/db";
import { run, runOperation } from "~/server/db/schema";

export const INVESTIGATION_GMAIL_CANDIDATE = "investigation_gmail_candidate";

type Client = DrizzleClient | DrizzleTransaction;

export type OperationKey = { runId: RunId; operationId: string };

type OperationState = "started" | "completed" | "failed";

/** The JSON a caller replays; its shape is owned by the writing site. */
type OperationResult = typeof runOperation.$inferInsert.result;

const matchesKey = (key: OperationKey) =>
  and(
    eq(runOperation.runId, key.runId),
    eq(runOperation.operationId, key.operationId),
  );

const matchesUpdatedAt = (updatedAt: Date) =>
  sql`date_trunc('milliseconds', ${runOperation.updatedAt}) = ${updatedAt.toISOString()}::timestamptz`;

const matchesLease = (
  key: OperationKey,
  fingerprint?: string,
  leaseUpdatedAt?: Date,
) =>
  fingerprint === undefined && leaseUpdatedAt === undefined
    ? matchesKey(key)
    : and(
        matchesKey(key),
        eq(runOperation.state, "started"),
        ...(fingerprint === undefined
          ? []
          : [eq(runOperation.inputFingerprint, fingerprint)]),
        ...(leaseUpdatedAt === undefined
          ? []
          : [matchesUpdatedAt(leaseUpdatedAt)]),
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
  const [row] = options.forUpdate ? await query.for("update") : await query;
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

async function insertOperationRows(
  client: Client,
  rows: OperationRow | OperationRow[],
  options: { ifAbsent?: boolean } = {},
): Promise<{ id: string; updatedAt: Date }[]> {
  const list = Array.isArray(rows) ? rows : [rows];
  if (list.length === 0) return [];
  return client.transaction(async (tx) => {
    const scopes = await tx
      .select({ retiredAt: run.retiredAt })
      .from(run)
      .where(inArray(run.id, [...new Set(list.map((row) => row.runId))]))
      .orderBy(asc(run.id))
      .for("no key update");
    if (scopes.some((scope) => scope.retiredAt !== null)) {
      if (options.ifAbsent) return [];
      throw new Error("This Run is retired; its operations are closed.");
    }
    const now = new Date(Date.now());
    const insert = tx.insert(runOperation).values(
      list.map((row) => ({
        runId: row.runId,
        operationId: row.operationId,
        kind: row.kind,
        inputFingerprint: row.inputFingerprint,
        state: row.state ?? "started",
        result: row.result,
        error: row.error === undefined ? undefined : row.error,
        executor: row.executor,
        completedAt: row.state === "completed" ? now : undefined,
        updatedAt: now,
      })),
    );
    return options.ifAbsent
      ? insert
          .onConflictDoNothing()
          .returning({ id: runOperation.id, updatedAt: runOperation.updatedAt })
      : insert.returning({
          id: runOperation.id,
          updatedAt: runOperation.updatedAt,
        });
  });
}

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
  const inserted = await insertOperationRows(client, rows, options);
  return inserted.length;
}

/**
 * Claim a fresh `started` operation lease if absent. Returns the lease
 * `updatedAt` timestamp written by this attempt, or `null` when a row already
 * exists or the Run is retired.
 */
export async function claimOperation(
  client: Client,
  row: OperationRow,
): Promise<Date | null> {
  const inserted = await insertOperationRows(client, row, { ifAbsent: true });
  return inserted[0]?.updatedAt ?? null;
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
 * compare-and-set on the state, fingerprint, and lease timestamp the caller
 * read, so two deliveries that read the same row cannot both claim it. Returns
 * the new lease `updatedAt` timestamp when claimed, or `null` if another
 * attempt moved the row first.
 */
export async function reclaimOperation(
  client: Client,
  key: OperationKey,
  input: {
    read: {
      kind?: string;
      state: string;
      inputFingerprint: string;
      updatedAt: Date;
    };
    inputFingerprint: string;
  },
): Promise<Date | null> {
  return client.transaction(async (tx) => {
    if (await lockOperationRun(tx, key))
      throw new Error("This Run is retired; its operations are closed.");
    const nowMs = Date.now();
    const readMs = input.read.updatedAt.getTime();
    const nextUpdatedAt = new Date(nowMs <= readMs ? readMs + 1 : nowMs);
    const claimed = await tx
      .update(runOperation)
      .set({
        state: "started",
        error: null,
        inputFingerprint: input.inputFingerprint,
        updatedAt: nextUpdatedAt,
      })
      .where(
        and(
          matchesKey(key),
          ...(input.read.kind === undefined
            ? []
            : [eq(runOperation.kind, input.read.kind)]),
          eq(runOperation.state, input.read.state),
          eq(runOperation.inputFingerprint, input.read.inputFingerprint),
          matchesUpdatedAt(input.read.updatedAt),
        ),
      )
      .returning({ updatedAt: runOperation.updatedAt });
    return claimed[0]?.updatedAt ?? null;
  });
}

/**
 * Store the operation's replayable result and mark it `completed`. Returns
 * `true` when this attempt still held the matching lease and updated the row,
 * or `false` when another attempt reclaimed or replaced it first.
 */
export async function completeOperation(
  client: Client,
  key: OperationKey,
  result: OperationResult,
  fingerprint?: string,
  leaseUpdatedAt?: Date,
): Promise<boolean> {
  return client.transaction(async (tx) => {
    if (await lockOperationRun(tx, key))
      throw new Error("This Run is retired; its operations are closed.");
    const completedAt = new Date(Date.now());
    const updated = await tx
      .update(runOperation)
      .set({
        state: "completed",
        result,
        error: null,
        completedAt,
        updatedAt: completedAt,
      })
      .where(matchesLease(key, fingerprint, leaseUpdatedAt))
      .returning({ id: runOperation.id });
    return updated.length > 0;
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

/**
 * Mark the operation `failed` with a bounded diagnostic. Returns `true` when
 * this attempt still held the matching lease and updated the row, or `false`
 * when the Run was retired or another attempt reclaimed the lease first.
 */
export async function failOperation(
  client: Client,
  key: OperationKey,
  error: string,
  result?: OperationResult,
  fingerprint?: string,
  leaseUpdatedAt?: Date,
): Promise<boolean> {
  return client.transaction(async (tx) => {
    if (await lockOperationRun(tx, key)) return false;
    const updated = await tx
      .update(runOperation)
      .set({
        state: "failed",
        error: error,
        result,
        updatedAt: new Date(Date.now()),
      })
      .where(matchesLease(key, fingerprint, leaseUpdatedAt))
      .returning({ id: runOperation.id });
    return updated.length > 0;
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
      error: error,
      updatedAt: new Date(),
    })
    .where(
      and(eq(runOperation.runId, runId), eq(runOperation.state, "started")),
    );
}
