/**
 * Transaction-scoped write recorder and generic merge undo.
 *
 * - `withWriteReceipt(tx, [options], run)` enables the Postgres row-level
 *   write-recorder triggers via transaction-local `cubby.write_receipt`,
 *   captures changed columns only for `UPDATE`s, supports nested calls joining
 *   the outer receipt (or opening a named inner `section` for a fold inside a
 *   larger import), and seals the receipt with a seal-time reference digest.
 * - `undoWriteReceipt(db, receiptId, actor)` runs under `withMoneyLock` plus
 *   any table-declared locks (e.g. `lockShipmentWrites`) in repo lock order,
 *   checks later live receipts, column-level after-images, reference digests,
 *   and append-only `Decision` state, then reverse-applies in vacate-then-fill
 *   and FK-safe order, restores `Decision`s by appending compensating rows +
 *   `distinct` for the undone pair, and runs table-keyed shared invariants.
 * - `inspectLatestUndoableMerge(db, entityKind, survivorId)` answers whether
 *   the latest merge into a record can be undone, or names exactly why not.
 */
import { AsyncLocalStorage } from "node:async_hooks";

import type { ActorContext } from "@cubby/schemas/context";
import { sql } from "drizzle-orm";

import type { Database, DrizzleTransaction } from "~/server/db";
import { boundTransaction, getDb } from "~/server/db/helpers/core";
import { uuidArrayParam } from "~/server/db/helpers/query";
import { withMoneyLock } from "~/server/db/money-lock";
import {
  applyDecisionUndo,
  buildDecisionUndoPlan,
  checkDecisionUndoPlan,
  type DecisionUndoConflict,
  type RawDecisionReceiptEntry,
  type UndoneMergePair,
} from "~/server/db/write-recorder-decisions";
import {
  canonicalJsonKey,
  computeReferenceDigest,
  diffReferenceDigests,
} from "~/server/db/write-recorder-digest";
import type {
  WriteReceiptOp,
  WriteReceiptReferenceDigest,
  WriteReceiptReferenceDigestTarget,
} from "~/server/db/write-recorder-schema";
import {
  recordedWriteTables,
  writeRecorderIgnoredColumnsByTable,
  writeRecorderTableClassification,
} from "~/server/db/write-recorder-tables";

export type RestoredRowSnapshot = {
  tableName: string;
  pk: Record<string, unknown>;
  netOp: "insert" | "update" | "delete";
  beforeUndo: Record<string, unknown> | null;
  afterUndo: Record<string, unknown> | null;
};

export type UndoWriteReceiptHooks = {
  acquireLocks?: (
    tx: DrizzleTransaction,
    touchedTables: readonly string[],
  ) => Promise<void>;
  afterRestore?: (
    tx: DrizzleTransaction,
    allRowsByTable: ReadonlyMap<string, readonly RestoredRowSnapshot[]>,
  ) => Promise<void>;
  onUndoneAudit?: (
    tx: DrizzleTransaction,
    info: {
      receiptId: string;
      entityKind: string;
      survivorId: string;
      donorIds: readonly string[];
      actor: ActorContext;
    },
  ) => Promise<void>;
};

export type WriteRecorderTx = Database | DrizzleTransaction;

type ExecutableTx = Pick<DrizzleTransaction, "execute">;

function executable(tx: WriteRecorderTx): ExecutableTx {
  return "execute" in tx ? tx : getDb(tx);
}

function asTransaction(tx: WriteRecorderTx): DrizzleTransaction {
  if ("rollback" in tx) return tx;
  const open = boundTransaction(tx);
  if (open) return open;
  throw new Error("Write recorder requires an open transaction");
}

export type WriteReceiptEntryRow = {
  receiptId: string;
  seq: string | number;
  tableName: string;
  pk: Record<string, unknown>;
  op: WriteReceiptOp;
  before: Record<string, unknown> | null;
  after: Record<string, unknown> | null;
};

export type CollapsedRowChange = {
  tableName: string;
  pk: Record<string, unknown>;
  pkKey: string;
  netOp: "insert" | "update" | "delete";
  firstSeq: number;
  lastSeq: number;
  /** Changed columns only for `update`; full deleted row for `delete`; `null` for `insert`. */
  firstBefore: Record<string, unknown> | null;
  /** Changed columns only for `update`; full inserted row for `insert`; `null` for `delete`. */
  lastAfter: Record<string, unknown> | null;
};

export type UndoConflictMismatch = {
  tableName: string;
  pk: Record<string, unknown>;
  label?: string;
  reason:
    | "row_missing"
    | "row_reappeared"
    | "column_changed"
    | "decision_superseded"
    | "reference_added"
    | "reference_removed"
    | "reference_changed"
    | "later_live_receipt";
  detail?: string;
  blockingReceiptId?: string;
  changedColumns?: Array<{
    column: string;
    expected: unknown;
    actual: unknown;
  }>;
};

export class WriteReceiptUndoConflictError extends Error {
  readonly receiptId: string;
  readonly conflicts: readonly UndoConflictMismatch[];

  constructor(receiptId: string, conflicts: readonly UndoConflictMismatch[]) {
    super(formatUndoRefusalMessage(receiptId, conflicts));
    this.name = "WriteReceiptUndoConflictError";
    this.receiptId = receiptId;
    this.conflicts = conflicts;
  }
}

function formatUndoRefusalMessage(
  receiptId: string,
  conflicts: readonly UndoConflictMismatch[],
): string {
  const summary = conflicts
    .slice(0, 6)
    .map((c) => {
      const target = c.label ?? `${c.tableName}(${JSON.stringify(c.pk)})`;
      if (c.reason === "later_live_receipt") {
        return `blocked by later merge receipt ${c.blockingReceiptId ?? "unknown"}${c.detail ? ` (${c.detail})` : ""}`;
      }
      if (c.reason === "reference_added") {
        return `new referencing record ${target} added after merge`;
      }
      if (c.reason === "reference_removed") {
        return `referencing record ${target} removed after merge`;
      }
      if (c.reason === "reference_changed") {
        return `referencing record ${target} edited after merge`;
      }
      if (c.reason === "decision_superseded") {
        return `decision ${c.detail ?? target} was superseded`;
      }
      return `${target}: ${c.reason}${
        c.changedColumns?.length
          ? ` [${c.changedColumns.map((d) => d.column).join(", ")}]`
          : ""
      }`;
    })
    .join("; ");
  return `Cannot undo merge receipt ${receiptId}: ${summary}`;
}

export type WriteReceiptOptions = {
  /** Named inner section (e.g. a fold inside a larger import) opens its own receipt. */
  section?: string;
  entityKind?: string;
  survivorId?: string;
  donorIds?: readonly string[];
  actor?: ActorContext;
};

export type WriteReceiptResult<T> = {
  receiptId: string;
  value: T;
};

export type UndoWriteReceiptResult = {
  receiptId: string;
  alreadyUndone: boolean;
  restoredRows: number;
  deletedRows: number;
  reinsertedRows: number;
  restoredDecisions: number;
  appendedDecisions: number;
  tablesTouched: string[];
};

export type WriteReceiptInspection =
  | {
      status: "undoable";
      receiptId: string;
      entityKind: string | null;
      survivorId: string | null;
      donorIds: string[];
      createdAt: Date;
    }
  | {
      status: "already_undone";
      receiptId: string;
      entityKind: string | null;
      survivorId: string | null;
      donorIds: string[];
      createdAt: Date;
      undoneAt: Date;
    }
  | {
      status: "blocked";
      receiptId: string;
      entityKind: string | null;
      survivorId: string | null;
      donorIds: string[];
      createdAt: Date;
      reason: string;
      conflicts: UndoConflictMismatch[];
    }
  | {
      status: "not_found";
      receiptId: string;
      reason: string;
    };

type ActiveReceiptFrame = {
  receiptId: string;
  metadata: {
    entityKind?: string;
    survivorId?: string;
    donorIds?: string[];
  };
};

const activeReceiptStorage = new AsyncLocalStorage<ActiveReceiptFrame>();

/** Active write receipt ID inside `withWriteReceipt`, or `null` outside one. */
export function currentWriteReceiptId(): string | null {
  return activeReceiptStorage.getStore()?.receiptId ?? null;
}

type TableColumnMeta = {
  name: string;
  generated: boolean;
  identityAlways: boolean;
};

export function jsonbEqual(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (left === null || right === null) return false;
  if (typeof left !== typeof right) return false;
  if (typeof left !== "object") return false;
  if (Array.isArray(left) !== Array.isArray(right)) return false;
  if (Array.isArray(left) && Array.isArray(right)) {
    if (left.length !== right.length) return false;
    for (let i = 0; i < left.length; i++) {
      if (!jsonbEqual(left[i], right[i])) return false;
    }
    return true;
  }
  const l = left as Record<string, unknown>;
  const r = right as Record<string, unknown>;
  const lKeys = Object.keys(l);
  const rKeys = Object.keys(r);
  if (lKeys.length !== rKeys.length) return false;
  for (const key of lKeys) {
    if (!Object.hasOwn(r, key) || !jsonbEqual(l[key], r[key])) return false;
  }
  return true;
}

type RowCollapseState = {
  tableName: string;
  pk: Record<string, unknown>;
  pkKey: string;
  netOp: "insert" | "update" | "delete" | "noop";
  firstSeq: number;
  lastSeq: number;
  firstBefore: Record<string, unknown> | null;
  lastAfter: Record<string, unknown> | null;
};

function initialRowCollapseState(
  entry: WriteReceiptEntryRow,
  pkKey: string,
  seq: number,
): RowCollapseState {
  if (entry.op === "INSERT") {
    return {
      tableName: entry.tableName,
      pk: entry.pk,
      pkKey,
      netOp: "insert",
      firstSeq: seq,
      lastSeq: seq,
      firstBefore: null,
      lastAfter: entry.after ? { ...entry.after } : null,
    };
  }
  if (entry.op === "DELETE") {
    return {
      tableName: entry.tableName,
      pk: entry.pk,
      pkKey,
      netOp: "delete",
      firstSeq: seq,
      lastSeq: seq,
      firstBefore: entry.before ? { ...entry.before } : null,
      lastAfter: null,
    };
  }
  return {
    tableName: entry.tableName,
    pk: entry.pk,
    pkKey,
    netOp: "update",
    firstSeq: seq,
    lastSeq: seq,
    firstBefore: entry.before ? { ...entry.before } : {},
    lastAfter: entry.after ? { ...entry.after } : {},
  };
}

function mergeEntryIntoCollapseState(
  existing: RowCollapseState,
  entry: WriteReceiptEntryRow,
  seq: number,
): void {
  existing.lastSeq = seq;
  if (existing.netOp === "insert") {
    if (entry.op === "UPDATE" && entry.after && existing.lastAfter) {
      Object.assign(existing.lastAfter, entry.after);
    } else if (entry.op === "DELETE") {
      existing.netOp = "noop";
      existing.firstBefore = null;
      existing.lastAfter = null;
    } else if (entry.op === "INSERT") {
      existing.lastAfter = entry.after ? { ...entry.after } : null;
    }
    return;
  }
  if (existing.netOp === "update") {
    if (entry.op === "UPDATE" && entry.before && entry.after) {
      existing.firstBefore ??= {};
      existing.lastAfter ??= {};
      for (const [k, v] of Object.entries(entry.before)) {
        if (!(k in existing.firstBefore)) existing.firstBefore[k] = v;
      }
      for (const [k, v] of Object.entries(entry.after)) {
        existing.lastAfter[k] = v;
      }
    } else if (entry.op === "DELETE" && entry.before) {
      existing.netOp = "delete";
      existing.firstBefore = { ...entry.before, ...existing.firstBefore };
      existing.lastAfter = null;
    }
    return;
  }
  if (existing.netOp === "delete") {
    if (entry.op === "INSERT" && entry.after && existing.firstBefore) {
      const beforeDiff: Record<string, unknown> = {};
      const afterDiff: Record<string, unknown> = {};
      const keys = new Set([
        ...Object.keys(existing.firstBefore),
        ...Object.keys(entry.after),
      ]);
      for (const k of keys) {
        const b = existing.firstBefore[k] ?? null;
        const a = entry.after[k] ?? null;
        if (!jsonbEqual(b, a)) {
          beforeDiff[k] = b;
          afterDiff[k] = a;
        }
      }
      existing.netOp = "update";
      existing.firstBefore = beforeDiff;
      existing.lastAfter = afterDiff;
    }
    return;
  }
  if (entry.op === "INSERT") {
    existing.netOp = "insert";
    existing.firstBefore = null;
    existing.lastAfter = entry.after ? { ...entry.after } : null;
  }
}

/**
 * Collapse an ordered sequence of receipt entries (where `UPDATE` rows carry
 * changed columns only) into per-row net changes.
 */
export function collapseWriteReceiptEntries(
  entries: readonly WriteReceiptEntryRow[],
): CollapsedRowChange[] {
  const byRow = new Map<string, RowCollapseState>();
  for (const entry of entries) {
    if (writeRecorderTableClassification(entry.tableName) !== "recorded") {
      continue;
    }
    const seq = Number(entry.seq);
    const pkKey = `${entry.tableName}\0${canonicalJsonKey(entry.pk)}`;
    const existing = byRow.get(pkKey);
    if (!existing) {
      byRow.set(pkKey, initialRowCollapseState(entry, pkKey, seq));
    } else {
      mergeEntryIntoCollapseState(existing, entry, seq);
    }
  }

  const collapsed: CollapsedRowChange[] = [];
  for (const state of byRow.values()) {
    if (state.netOp === "noop") continue;
    if (state.netOp === "update") {
      const before = state.firstBefore ?? {};
      const after = state.lastAfter ?? {};
      const trimmedBefore: Record<string, unknown> = {};
      const trimmedAfter: Record<string, unknown> = {};
      for (const k of Object.keys(after)) {
        if (jsonbEqual(before[k] ?? null, after[k] ?? null)) continue;
        trimmedBefore[k] = before[k] ?? null;
        trimmedAfter[k] = after[k] ?? null;
      }
      if (Object.keys(trimmedAfter).length === 0) continue;
      collapsed.push({
        tableName: state.tableName,
        pk: state.pk,
        pkKey: state.pkKey,
        netOp: "update",
        firstSeq: state.firstSeq,
        lastSeq: state.lastSeq,
        firstBefore: trimmedBefore,
        lastAfter: trimmedAfter,
      });
    } else {
      collapsed.push({
        tableName: state.tableName,
        pk: state.pk,
        pkKey: state.pkKey,
        netOp: state.netOp,
        firstSeq: state.firstSeq,
        lastSeq: state.lastSeq,
        firstBefore: state.firstBefore,
        lastAfter: state.lastAfter,
      });
    }
  }
  return collapsed;
}

/**
 * Enable the transaction-local write recorder for `run`.
 *
 * - Nested calls without `options.section` join the outer receipt.
 * - Nested calls WITH `options.section` open a named inner receipt (e.g. for a
 *   fold inside a larger import), seal it on exit, and restore the outer GUC.
 * - Sealing happens at the end of the opening `withWriteReceipt`, computing
 *   the seal-time reference digest across all survivor and donor targets.
 */
export async function withWriteReceipt<T>(
  tx: WriteRecorderTx,
  run: (tx: WriteRecorderTx) => Promise<T>,
): Promise<WriteReceiptResult<T>>;
export async function withWriteReceipt<T>(
  tx: WriteRecorderTx,
  options: WriteReceiptOptions,
  run: (tx: WriteRecorderTx) => Promise<T>,
): Promise<WriteReceiptResult<T>>;
export async function withWriteReceipt<T>(
  tx: WriteRecorderTx,
  optionsOrRun: WriteReceiptOptions | ((tx: WriteRecorderTx) => Promise<T>),
  maybeRun?: (tx: WriteRecorderTx) => Promise<T>,
): Promise<WriteReceiptResult<T>> {
  const options: WriteReceiptOptions =
    typeof optionsOrRun === "function" ? {} : optionsOrRun;
  const run = typeof optionsOrRun === "function" ? optionsOrRun : maybeRun!;

  const outer = activeReceiptStorage.getStore();
  if (outer && !options.section) {
    if (!outer.metadata.entityKind && options.entityKind) {
      outer.metadata.entityKind = options.entityKind;
    }
    if (!outer.metadata.survivorId && options.survivorId) {
      outer.metadata.survivorId = options.survivorId;
    }
    if (
      (!outer.metadata.donorIds || outer.metadata.donorIds.length === 0) &&
      options.donorIds?.length
    ) {
      outer.metadata.donorIds = [...options.donorIds];
    }
    const value = await run(tx);
    return { receiptId: outer.receiptId, value };
  }

  const client = executable(tx);
  const receiptId = crypto.randomUUID();
  const priorRes = await client.execute<{ value: string | null }>(
    sql`SELECT current_setting('cubby.write_receipt', true) AS value`,
  );
  const prior = priorRes.rows[0]?.value ?? "";
  const actorKind = !options.actor
    ? null
    : options.actor.channel === "system"
      ? "system"
      : options.actor.agentId
        ? "agent"
        : "member";
  const actorId = options.actor
    ? (options.actor.agentId ?? options.actor.userId)
    : null;

  await client.execute(sql`
    INSERT INTO "WriteReceipt" (
      "id", "parentReceiptId", "section", "entityKind", "survivorId",
      "donorIds", "actorKind", "actorId"
    ) VALUES (
      ${receiptId}::uuid,
      ${outer?.receiptId ?? null}::uuid,
      ${options.section ?? null},
      ${options.entityKind ?? null},
      ${options.survivorId ?? null}::uuid,
      ${options.donorIds ? JSON.stringify([...options.donorIds]) : null}::jsonb,
      ${actorKind},
      ${actorId}
    )
  `);
  await client.execute(
    sql`SELECT set_config('cubby.write_receipt', ${receiptId}, true)`,
  );

  const frame: ActiveReceiptFrame = {
    receiptId,
    metadata: {
      entityKind: options.entityKind,
      survivorId: options.survivorId,
      donorIds: options.donorIds ? [...options.donorIds] : undefined,
    },
  };

  let succeeded = false;
  try {
    const value = await activeReceiptStorage.run(frame, () => run(tx));
    succeeded = true;

    // Pause recording before sealing so seal metadata writes are not recorded.
    await client.execute(
      sql`SELECT set_config('cubby.write_receipt', ${prior}, true)`,
    );

    const { targets, inferredEntityKind, inferredSurvivorId, inferredDonors } =
      await discoverMergeTargetsForReceipt(client, receiptId, frame.metadata);

    const digest = await computeReferenceDigest(client, targets);
    const finalEntityKind = frame.metadata.entityKind ?? inferredEntityKind;
    const finalSurvivorId = frame.metadata.survivorId ?? inferredSurvivorId;
    const finalDonorIds =
      frame.metadata.donorIds && frame.metadata.donorIds.length > 0
        ? frame.metadata.donorIds
        : inferredDonors;

    await client.execute(sql`
      UPDATE "WriteReceipt"
      SET
        "sealedAt" = now(),
        "entityKind" = ${finalEntityKind},
        "survivorId" = ${finalSurvivorId}::uuid,
        "donorIds" = ${finalDonorIds.length > 0 ? JSON.stringify(finalDonorIds) : null}::jsonb,
        "referenceDigest" = ${JSON.stringify(digest)}::jsonb
      WHERE "id" = ${receiptId}::uuid
    `);

    return { receiptId, value };
  } finally {
    if (!succeeded) {
      try {
        await client.execute(
          sql`SELECT set_config('cubby.write_receipt', ${prior}, true)`,
        );
      } catch {
        // SILENT: transaction may already be in an aborted state (`25P02`) when `run` throws.
      }
    }
  }
}

/**
 * Discover every survivor and donor `(entityKind, entityId)` merged during
 * `receiptId` by reading `"Entity"` rows whose `mergedIntoId` became non-null,
 * unioned with explicit `metadata` from `withWriteReceipt`.
 */
async function discoverMergeTargetsForReceipt(
  client: ExecutableTx,
  receiptId: string,
  metadata: ActiveReceiptFrame["metadata"],
): Promise<{
  targets: WriteReceiptReferenceDigestTarget[];
  inferredEntityKind: string | null;
  inferredSurvivorId: string | null;
  inferredDonors: string[];
}> {
  const targets: WriteReceiptReferenceDigestTarget[] = [];
  if (metadata.entityKind && metadata.survivorId) {
    targets.push({
      entityKind: metadata.entityKind,
      entityId: metadata.survivorId,
    });
    for (const donorId of metadata.donorIds ?? []) {
      targets.push({ entityKind: metadata.entityKind, entityId: donorId });
    }
  }

  // Inspect Entity entries where mergedIntoId was set during this receipt.
  const entityEntries = await client.execute<{
    pk: Record<string, unknown>;
    before: Record<string, unknown> | null;
    after: Record<string, unknown> | null;
  }>(sql`
    SELECT "pk", "before", "after"
    FROM "WriteReceiptEntry"
    WHERE "receiptId" = ${receiptId}::uuid
      AND "tableName" = 'Entity'
      AND "op" = 'UPDATE'
    ORDER BY "seq" ASC
  `);

  const mergedPairs: Array<{ donorId: string; survivorId: string }> = [];
  const entityIds = new Set<string>();
  for (const row of entityEntries.rows) {
    const donorId = typeof row.pk.id === "string" ? row.pk.id : null;
    const beforeMerged = row.before?.mergedIntoId ?? null;
    const afterMerged =
      typeof row.after?.mergedIntoId === "string"
        ? row.after.mergedIntoId
        : null;
    if (donorId && beforeMerged === null && afterMerged !== null) {
      mergedPairs.push({ donorId, survivorId: afterMerged });
      entityIds.add(donorId);
      entityIds.add(afterMerged);
    }
  }

  let inferredEntityKind: string | null = null;
  let inferredSurvivorId: string | null = null;
  const inferredDonors: string[] = [];

  if (entityIds.size > 0) {
    const kindsRes = await client.execute<{ id: string; kind: string }>(sql`
      SELECT id, kind
      FROM "Entity"
      WHERE id = ANY(${uuidArrayParam([...entityIds])})
    `);
    const kindById = new Map(kindsRes.rows.map((r) => [r.id, r.kind]));
    for (const { donorId, survivorId } of mergedPairs) {
      const kind = kindById.get(survivorId) ?? kindById.get(donorId);
      if (!kind) continue;
      targets.push(
        { entityKind: kind, entityId: survivorId },
        { entityKind: kind, entityId: donorId },
      );
      if (!inferredSurvivorId) {
        inferredEntityKind = kind;
        inferredSurvivorId = survivorId;
      }
      if (survivorId === inferredSurvivorId) {
        inferredDonors.push(donorId);
      }
    }
  }

  return { targets, inferredEntityKind, inferredSurvivorId, inferredDonors };
}

async function loadTableColumns(
  client: ExecutableTx,
  tableNames: readonly string[],
): Promise<Map<string, TableColumnMeta[]>> {
  if (tableNames.length === 0) return new Map();
  const res = await client.execute<{
    tableName: string;
    name: string;
    attgenerated: string;
    attidentity: string;
  }>(sql`
    SELECT
      c.relname AS "tableName",
      a.attname AS "name",
      a.attgenerated AS "attgenerated",
      a.attidentity AS "attidentity"
    FROM pg_attribute a
    JOIN pg_class c ON c.oid = a.attrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public'
      AND c.relname = ANY(ARRAY[${sql.join(
        tableNames.map((t) => sql`${t}`),
        sql`, `,
      )}]::text[])
      AND a.attnum > 0
      AND NOT a.attisdropped
    ORDER BY c.relname, a.attnum
  `);
  const byTable = new Map<string, TableColumnMeta[]>();
  for (const row of res.rows) {
    const list = byTable.get(row.tableName) ?? [];
    list.push({
      name: row.name,
      generated: row.attgenerated !== "",
      identityAlways: row.attidentity === "a",
    });
    byTable.set(row.tableName, list);
  }
  return byTable;
}

function pkColumnsMap(): Map<string, readonly string[]> {
  return new Map(
    recordedWriteTables().map(({ table, pkColumns }) => [table, pkColumns]),
  );
}

function pkWhereSql(pkColumns: readonly string[]) {
  return sql.join(
    pkColumns.map(
      (col) => sql`t.${sql.identifier(col)} = k.${sql.identifier(col)}`,
    ),
    sql` AND `,
  );
}

function rowScalarValues(row: Record<string, unknown> | null): Set<string> {
  const values = new Set<string>();
  if (!row) return values;
  for (const val of Object.values(row)) {
    if (typeof val === "string" || typeof val === "number") {
      values.add(String(val));
    }
  }
  return values;
}

function pkScalarValues(changes: readonly CollapsedRowChange[]): Set<string> {
  const values = new Set<string>();
  for (const change of changes) {
    for (const val of Object.values(change.pk)) {
      if (typeof val === "string" || typeof val === "number") {
        values.add(String(val));
      }
    }
  }
  return values;
}

function intersects(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  for (const item of a) {
    if (b.has(item)) return true;
  }
  return false;
}

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

async function enrichConflictLabels(
  client: ExecutableTx,
  conflicts: UndoConflictMismatch[],
): Promise<UndoConflictMismatch[]> {
  const uuids = new Set<string>();
  for (const c of conflicts) {
    const id = c.pk.id;
    if (typeof id === "string" && UUID_RE.test(id)) uuids.add(id);
  }
  if (uuids.size === 0) return conflicts;

  const res = await client.execute<{
    id: string;
    kind: string;
    shortcode: string | null;
  }>(sql`
    SELECT id, kind, shortcode
    FROM "Entity"
    WHERE id = ANY(${uuidArrayParam([...uuids])})
  `);
  const byId = new Map(res.rows.map((r) => [r.id, r]));

  for (const c of conflicts) {
    if (c.label) continue;
    const id = typeof c.pk.id === "string" ? c.pk.id : null;
    const entity = id ? byId.get(id) : undefined;
    if (entity?.shortcode) {
      c.label = `${entity.shortcode} (${c.tableName})`;
    }
  }
  return conflicts;
}

async function applyUpdate(
  client: ExecutableTx,
  tableName: string,
  pk: Record<string, unknown>,
  pkColumns: readonly string[],
  targetPatch: Record<string, unknown>,
  columnsToWrite: readonly string[],
): Promise<void> {
  if (columnsToWrite.length === 0) return;
  const setClauses = sql.join(
    columnsToWrite.map(
      (col) => sql`${sql.identifier(col)} = r.${sql.identifier(col)}`,
    ),
    sql`, `,
  );
  await client.execute(sql`
    UPDATE ${sql.identifier(tableName)} AS t
    SET ${setClauses}
    FROM jsonb_populate_record(NULL::${sql.identifier(tableName)}, ${JSON.stringify(targetPatch)}::jsonb) AS r,
         jsonb_populate_record(NULL::${sql.identifier(tableName)}, ${JSON.stringify(pk)}::jsonb) AS k
    WHERE ${pkWhereSql(pkColumns)}
  `);
}

async function applyDelete(
  client: ExecutableTx,
  tableName: string,
  pk: Record<string, unknown>,
  pkColumns: readonly string[],
): Promise<void> {
  await client.execute(sql`
    DELETE FROM ${sql.identifier(tableName)} AS t
    USING jsonb_populate_record(NULL::${sql.identifier(tableName)}, ${JSON.stringify(pk)}::jsonb) AS k
    WHERE ${pkWhereSql(pkColumns)}
  `);
}

async function applyInsert(
  client: ExecutableTx,
  tableName: string,
  row: Record<string, unknown>,
  writableColumns: readonly string[],
  hasIdentityAlways: boolean,
): Promise<void> {
  const colList = sql.join(
    writableColumns.map((col) => sql.identifier(col)),
    sql`, `,
  );
  const selectList = sql.join(
    writableColumns.map((col) => sql`r.${sql.identifier(col)}`),
    sql`, `,
  );
  const overriding = hasIdentityAlways ? sql`OVERRIDING SYSTEM VALUE` : sql``;
  await client.execute(sql`
    INSERT INTO ${sql.identifier(tableName)} (${colList})
    ${overriding}
    SELECT ${selectList}
    FROM jsonb_populate_record(NULL::${sql.identifier(tableName)}, ${JSON.stringify(row)}::jsonb) AS r
  `);
}

type LoadedReceiptHeader = {
  id: string;
  createdAt: Date | string;
  sealedAt: Date | string | null;
  undoneAt: Date | string | null;
  entityKind: string | null;
  survivorId: string | null;
  donorIds: string[] | null;
  referenceDigest: WriteReceiptReferenceDigest | null;
};

function toDate(value: Date | string): Date {
  return value instanceof Date ? value : new Date(value);
}

type CheckedReceiptPlan = {
  receipt: LoadedReceiptHeader;
  collapsed: CollapsedRowChange[];
  currentRowByPkKey: Map<string, Record<string, unknown> | null>;
  columnsByTable: Map<string, TableColumnMeta[]>;
  decisionPlan: ReturnType<typeof buildDecisionUndoPlan>;
  conflicts: UndoConflictMismatch[];
};

async function checkReceiptUndoPlan(
  client: ExecutableTx,
  receipt: LoadedReceiptHeader,
  options: { forUpdate: boolean },
): Promise<CheckedReceiptPlan> {
  const entriesRes = await client.execute<WriteReceiptEntryRow>(sql`
    SELECT "receiptId", "seq", "tableName", "pk", "op", "before", "after"
    FROM "WriteReceiptEntry"
    WHERE "receiptId" = ${receipt.id}::uuid
    ORDER BY "seq" ASC
  `);

  const collapsed = collapseWriteReceiptEntries(entriesRes.rows);
  const decisionEntries: RawDecisionReceiptEntry[] = entriesRes.rows
    .filter((r) => r.tableName === "Decision")
    .map((r) => ({
      seq: Number(r.seq),
      pk: r.pk,
      op: r.op,
      before: r.before,
      after: r.after,
    }));
  const decisionPlan = buildDecisionUndoPlan(decisionEntries, jsonbEqual);

  const conflicts: UndoConflictMismatch[] = [];

  // 1. Later-live-receipt check: any later sealed, non-undone receipt touching
  //    any of the same recorded or updated-Decision rows blocks undo and is named.
  const laterRes = await client.execute<{
    blockingReceiptId: string;
    entityKind: string | null;
    survivorId: string | null;
    survivorShortcode: string | null;
    tableName: string;
    pk: Record<string, unknown>;
  }>(sql`
    SELECT DISTINCT ON (r."id")
      r."id" AS "blockingReceiptId",
      r."entityKind",
      r."survivorId",
      e."shortcode" AS "survivorShortcode",
      e2."tableName",
      e2."pk"
    FROM "WriteReceiptEntry" e1
    JOIN "WriteReceiptEntry" e2
      ON e2."tableName" = e1."tableName"
     AND e2."pk" = e1."pk"
     AND e2."receiptId" <> e1."receiptId"
    JOIN "WriteReceipt" r
      ON r."id" = e2."receiptId"
    LEFT JOIN "Entity" e
      ON e."id" = r."survivorId"
    WHERE e1."receiptId" = ${receipt.id}::uuid
      AND r."undoneAt" IS NULL
      AND r."sealedAt" IS NOT NULL
      AND (
        r."createdAt" > ${toDate(receipt.createdAt)}
        OR (r."createdAt" = ${toDate(receipt.createdAt)} AND e2."seq" > e1."seq")
      )
    ORDER BY r."id", r."createdAt" ASC
  `);

  for (const row of laterRes.rows) {
    const detail = row.survivorShortcode
      ? `${row.entityKind ?? "record"} ${row.survivorShortcode}`
      : (row.entityKind ?? undefined);
    conflicts.push({
      tableName: row.tableName,
      pk: row.pk,
      reason: "later_live_receipt",
      blockingReceiptId: row.blockingReceiptId,
      detail,
    });
  }

  // 2. Column-level after-image check on all collapsed recorded rows.
  const tablesTouched = [...new Set(collapsed.map((c) => c.tableName))].sort();
  const columnsByTable = await loadTableColumns(client, tablesTouched);
  const pkColsByTable = pkColumnsMap();
  const ignoredByTable = writeRecorderIgnoredColumnsByTable();
  const currentRowByPkKey = new Map<string, Record<string, unknown> | null>();
  const lockClause = options.forUpdate ? sql`FOR UPDATE` : sql``;

  const sortedForLock = [...collapsed].sort((a, b) =>
    a.pkKey.localeCompare(b.pkKey),
  );
  for (const change of sortedForLock) {
    const pkCols = pkColsByTable.get(change.tableName);
    if (!pkCols) {
      throw new Error(
        `No PK metadata for recorded table "${change.tableName}"`,
      );
    }
    const res = await client.execute<{ row: Record<string, unknown> }>(sql`
      SELECT to_jsonb(t) AS row
      FROM ${sql.identifier(change.tableName)} AS t,
           jsonb_populate_record(NULL::${sql.identifier(change.tableName)}, ${JSON.stringify(change.pk)}::jsonb) AS k
      WHERE ${pkWhereSql(pkCols)}
      ${lockClause}
    `);
    const current = res.rows[0]?.row ?? null;
    currentRowByPkKey.set(change.pkKey, current);

    if (change.netOp === "delete") {
      if (current !== null) {
        conflicts.push({
          tableName: change.tableName,
          pk: change.pk,
          reason: "row_reappeared",
        });
      }
      continue;
    }

    if (current === null) {
      conflicts.push({
        tableName: change.tableName,
        pk: change.pk,
        reason: "row_missing",
      });
      continue;
    }

    const tableCols = columnsByTable.get(change.tableName) ?? [];
    const generatedSet = new Set(
      tableCols.filter((c) => c.generated).map((c) => c.name),
    );
    const ignored = ignoredByTable.get(change.tableName);
    const colsToCheck = Object.keys(change.lastAfter ?? {});
    const changedColumns: Array<{
      column: string;
      expected: unknown;
      actual: unknown;
    }> = [];

    for (const col of colsToCheck) {
      if (col === "updatedAt" || generatedSet.has(col) || ignored?.has(col)) {
        continue;
      }
      const expected = change.lastAfter?.[col] ?? null;
      const actual = current[col] ?? null;
      if (!jsonbEqual(expected, actual)) {
        changedColumns.push({ column: col, expected, actual });
      }
    }
    if (changedColumns.length > 0) {
      conflicts.push({
        tableName: change.tableName,
        pk: change.pk,
        reason: "column_changed",
        changedColumns,
      });
    }
  }

  // 3. Append-only Decision check (physical updates + current state of inserts).
  const decisionConflicts: DecisionUndoConflict[] = await checkDecisionUndoPlan(
    client,
    decisionPlan,
    jsonbEqual,
    options,
  );
  conflicts.push(...decisionConflicts);

  // 4. Reference digest check: detects newly added referencing rows or edits
  //    to untouched referencing rows (e.g. an edited surviving Expense line).
  if (receipt.referenceDigest && receipt.referenceDigest.targets.length > 0) {
    const liveDigest = await computeReferenceDigest(
      client,
      receipt.referenceDigest.targets,
    );
    const digestDiffs = diffReferenceDigests(
      receipt.referenceDigest,
      liveDigest,
    );
    // Avoid duplicate reporting for rows already flagged by column-level check.
    const alreadyFlagged = new Set(
      conflicts
        .filter((c) => c.reason !== "later_live_receipt")
        .map((c) => `${c.tableName}\0${canonicalJsonKey(c.pk)}`),
    );
    for (const diff of digestDiffs) {
      const key = `${diff.tableName}\0${canonicalJsonKey(diff.pk)}`;
      if (alreadyFlagged.has(key)) continue;
      conflicts.push({
        tableName: diff.tableName,
        pk: diff.pk,
        reason: diff.reason,
      });
    }
  }

  await enrichConflictLabels(client, conflicts);

  return {
    receipt,
    collapsed,
    currentRowByPkKey,
    columnsByTable,
    decisionPlan,
    conflicts,
  };
}

/**
 * Inspect whether a specific write receipt can currently be undone without
 * modifying any data.
 */
export async function inspectWriteReceiptUndo(
  db: WriteRecorderTx,
  receiptId: string,
): Promise<WriteReceiptInspection> {
  const client = executable(db);
  const res = await client.execute<LoadedReceiptHeader>(sql`
    SELECT "id", "createdAt", "sealedAt", "undoneAt", "entityKind",
           "survivorId", "donorIds", "referenceDigest"
    FROM "WriteReceipt"
    WHERE "id" = ${receiptId}::uuid
  `);
  const receipt = res.rows[0];
  if (!receipt || !receipt.sealedAt) {
    return {
      status: "not_found",
      receiptId,
      reason: `Merge receipt ${receiptId} was not found.`,
    };
  }
  if (receipt.undoneAt) {
    return {
      status: "already_undone",
      receiptId: receipt.id,
      entityKind: receipt.entityKind,
      survivorId: receipt.survivorId,
      donorIds: receipt.donorIds ?? [],
      createdAt: toDate(receipt.createdAt),
      undoneAt: toDate(receipt.undoneAt),
    };
  }

  const checked = await checkReceiptUndoPlan(client, receipt, {
    forUpdate: false,
  });
  if (checked.conflicts.length > 0) {
    return {
      status: "blocked",
      receiptId: receipt.id,
      entityKind: receipt.entityKind,
      survivorId: receipt.survivorId,
      donorIds: receipt.donorIds ?? [],
      createdAt: toDate(receipt.createdAt),
      reason: formatUndoRefusalMessage(receipt.id, checked.conflicts),
      conflicts: checked.conflicts,
    };
  }
  return {
    status: "undoable",
    receiptId: receipt.id,
    entityKind: receipt.entityKind,
    survivorId: receipt.survivorId,
    donorIds: receipt.donorIds ?? [],
    createdAt: toDate(receipt.createdAt),
  };
}

/**
 * Inspect the latest sealed merge receipt into `(entityKind, survivorId)` and
 * report whether it can be undone or why it cannot.
 */
export async function inspectLatestUndoableMerge(
  db: WriteRecorderTx,
  entityKind: string,
  survivorId: string,
): Promise<WriteReceiptInspection | null> {
  const client = executable(db);
  const res = await client.execute<{ id: string }>(sql`
    SELECT "id"
    FROM "WriteReceipt"
    WHERE "entityKind" = ${entityKind}
      AND "survivorId" = ${survivorId}::uuid
      AND "sealedAt" IS NOT NULL
    ORDER BY "createdAt" DESC, "id" DESC
    LIMIT 1
  `);
  const latest = res.rows[0];
  if (!latest) return null;
  return inspectWriteReceiptUndo(db, latest.id);
}

/**
 * Undo a previously sealed write receipt atomically under the money lock plus
 * any table-declared locks (e.g. `lockShipmentWrites` when shipment tables
 * were touched) in the repo's lock order.
 */
export async function undoWriteReceipt(
  db: WriteRecorderTx,
  receiptId: string,
  actor?: ActorContext,
  hooks?: UndoWriteReceiptHooks,
): Promise<UndoWriteReceiptResult> {
  const runInsideTx = async (tx: DrizzleTransaction) =>
    undoWriteReceiptLocked(tx, receiptId, actor, hooks);

  if ("rollback" in db) {
    // Caller already opened a transaction (e.g. under money lock in tests).
    return runInsideTx(db);
  }
  return withMoneyLock(db, (lockedDb) => runInsideTx(asTransaction(lockedDb)));
}

type PartitionedUndoPhases = {
  phase1aVacateToDeleted: CollapsedRowChange[];
  phase1bSafe: CollapsedRowChange[];
  phase1cPreClearFkOnDeleted: Array<{
    change: CollapsedRowChange;
    colsToPreClear: string[];
  }>;
  phase2DeleteInserts: CollapsedRowChange[];
  phase3ReinsertDeletes: CollapsedRowChange[];
  phase3bLiveToLiveAfterReinsert: CollapsedRowChange[];
  phase4ReviveOrDeleted: CollapsedRowChange[];
};

function partitionUndoPhases(
  collapsed: readonly CollapsedRowChange[],
  currentRowByPkKey: ReadonlyMap<string, Record<string, unknown> | null>,
): PartitionedUndoPhases {
  const phase1aVacateToDeleted: CollapsedRowChange[] = [];
  const phase1bLiveToLive: CollapsedRowChange[] = [];
  const phase2DeleteInserts: CollapsedRowChange[] = [];
  const phase3ReinsertDeletes: CollapsedRowChange[] = [];
  const phase4ReviveOrDeleted: CollapsedRowChange[] = [];

  for (const change of collapsed) {
    if (change.netOp === "insert") {
      phase2DeleteInserts.push(change);
      continue;
    }
    if (change.netOp === "delete") {
      phase3ReinsertDeletes.push(change);
      continue;
    }
    const current = currentRowByPkKey.get(change.pkKey) ?? {};
    const beforeDeletedAt =
      "deletedAt" in (change.firstBefore ?? {})
        ? change.firstBefore!.deletedAt
        : (current.deletedAt ?? null);
    const afterDeletedAt =
      "deletedAt" in (change.lastAfter ?? {})
        ? change.lastAfter!.deletedAt
        : (current.deletedAt ?? null);
    const beforeLive =
      beforeDeletedAt === null || beforeDeletedAt === undefined;
    const afterLive = afterDeletedAt === null || afterDeletedAt === undefined;

    if (afterLive && !beforeLive) {
      phase1aVacateToDeleted.push(change);
    } else if (afterLive && beforeLive) {
      phase1bLiveToLive.push(change);
    } else {
      phase4ReviveOrDeleted.push(change);
    }
  }

  const phase3PkValues = pkScalarValues(phase3ReinsertDeletes);
  const phase1bSafe: CollapsedRowChange[] = [];
  const phase3bLiveToLiveAfterReinsert: CollapsedRowChange[] = [];
  for (const change of phase1bLiveToLive) {
    if (
      phase3PkValues.size > 0 &&
      intersects(rowScalarValues(change.firstBefore), phase3PkValues)
    ) {
      phase3bLiveToLiveAfterReinsert.push(change);
    } else {
      phase1bSafe.push(change);
    }
  }

  const phase2PkValues = pkScalarValues(phase2DeleteInserts);
  const phase1cPreClearFkOnDeleted: Array<{
    change: CollapsedRowChange;
    colsToPreClear: string[];
  }> = [];
  if (phase2PkValues.size > 0) {
    for (const change of phase4ReviveOrDeleted) {
      const before = change.firstBefore ?? {};
      const current = currentRowByPkKey.get(change.pkKey) ?? {};
      const cols = Object.keys(before).filter((col) => {
        if (col === "deletedAt") return false;
        const curVal = current[col];
        return (
          (typeof curVal === "string" || typeof curVal === "number") &&
          phase2PkValues.has(String(curVal))
        );
      });
      if (cols.length > 0) {
        phase1cPreClearFkOnDeleted.push({ change, colsToPreClear: cols });
      }
    }
  }

  return {
    phase1aVacateToDeleted,
    phase1bSafe,
    phase1cPreClearFkOnDeleted,
    phase2DeleteInserts,
    phase3ReinsertDeletes,
    phase3bLiveToLiveAfterReinsert,
    phase4ReviveOrDeleted,
  };
}

async function applyUndoPhases(
  tx: DrizzleTransaction,
  phases: PartitionedUndoPhases,
  columnsByTable: ReadonlyMap<string, TableColumnMeta[]>,
  pkColsByTable: ReadonlyMap<string, readonly string[]>,
): Promise<{
  restoredRows: number;
  deletedRows: number;
  reinsertedRows: number;
}> {
  const writableColsFor = (tableName: string, row: Record<string, unknown>) => {
    const meta = columnsByTable.get(tableName) ?? [];
    const generatedSet = new Set(
      meta.filter((c) => c.generated).map((c) => c.name),
    );
    return Object.keys(row).filter((col) => !generatedSet.has(col));
  };

  let restoredRows = 0;
  let deletedRows = 0;
  let reinsertedRows = 0;

  const applyPhaseUpdates = async (items: readonly CollapsedRowChange[]) => {
    for (const change of [...items].sort((a, b) => b.lastSeq - a.lastSeq)) {
      const pkCols = pkColsByTable.get(change.tableName)!;
      const cols = writableColsFor(change.tableName, change.firstBefore!);
      await applyUpdate(
        tx,
        change.tableName,
        change.pk,
        pkCols,
        change.firstBefore!,
        cols,
      );
      restoredRows += 1;
    }
  };

  await applyPhaseUpdates(phases.phase1aVacateToDeleted);
  await applyPhaseUpdates(phases.phase1bSafe);

  for (const { change, colsToPreClear } of phases.phase1cPreClearFkOnDeleted) {
    const pkCols = pkColsByTable.get(change.tableName)!;
    const meta = columnsByTable.get(change.tableName) ?? [];
    const generatedSet = new Set(
      meta.filter((c) => c.generated).map((c) => c.name),
    );
    const cols = colsToPreClear.filter((c) => !generatedSet.has(c));
    await applyUpdate(
      tx,
      change.tableName,
      change.pk,
      pkCols,
      change.firstBefore!,
      cols,
    );
  }

  for (const change of [...phases.phase2DeleteInserts].sort(
    (a, b) => b.lastSeq - a.lastSeq,
  )) {
    const pkCols = pkColsByTable.get(change.tableName)!;
    await applyDelete(tx, change.tableName, change.pk, pkCols);
    deletedRows += 1;
  }

  for (const change of [...phases.phase3ReinsertDeletes].sort(
    (a, b) => b.firstSeq - a.firstSeq,
  )) {
    const meta = columnsByTable.get(change.tableName) ?? [];
    const writable = writableColsFor(change.tableName, change.firstBefore!);
    const hasIdentityAlways = meta.some((c) => c.identityAlways);
    await applyInsert(
      tx,
      change.tableName,
      change.firstBefore!,
      writable,
      hasIdentityAlways,
    );
    reinsertedRows += 1;
  }

  await applyPhaseUpdates(phases.phase3bLiveToLiveAfterReinsert);
  await applyPhaseUpdates(phases.phase4ReviveOrDeleted);

  return { restoredRows, deletedRows, reinsertedRows };
}

function collectRestoredSnapshots(
  collapsed: readonly CollapsedRowChange[],
  currentRowByPkKey: ReadonlyMap<string, Record<string, unknown> | null>,
): {
  snapshotsByTable: Map<string, RestoredRowSnapshot[]>;
  undonePairs: UndoneMergePair[];
} {
  const snapshotsByTable = new Map<string, RestoredRowSnapshot[]>();
  const undonePairs: UndoneMergePair[] = [];

  for (const change of collapsed) {
    const currentBeforeUndo = currentRowByPkKey.get(change.pkKey) ?? null;
    const afterUndo =
      change.netOp === "insert"
        ? null
        : change.netOp === "delete"
          ? change.firstBefore
          : { ...currentBeforeUndo, ...change.firstBefore };

    const list = snapshotsByTable.get(change.tableName) ?? [];
    list.push({
      tableName: change.tableName,
      pk: change.pk,
      netOp: change.netOp,
      beforeUndo: currentBeforeUndo,
      afterUndo,
    });
    snapshotsByTable.set(change.tableName, list);

    if (
      change.tableName === "Entity" &&
      change.netOp === "update" &&
      typeof currentBeforeUndo?.mergedIntoId === "string" &&
      (afterUndo?.mergedIntoId ?? null) === null &&
      typeof afterUndo?.kind === "string" &&
      typeof change.pk.id === "string"
    ) {
      undonePairs.push({
        entityKind: afterUndo.kind,
        survivorId: currentBeforeUndo.mergedIntoId,
        donorId: change.pk.id,
      });
    }
  }

  return { snapshotsByTable, undonePairs };
}

async function undoWriteReceiptLocked(
  tx: DrizzleTransaction,
  receiptId: string,
  actor?: ActorContext,
  hooks?: UndoWriteReceiptHooks,
): Promise<UndoWriteReceiptResult> {
  // Read touched tables BEFORE acquiring any row locks so table-level locks
  // (e.g. Shipment lock) are taken in repo lock order: money -> shipment -> rows.
  const touchedRes = await tx.execute<{ tableName: string }>(sql`
    SELECT DISTINCT "tableName"
    FROM "WriteReceiptEntry"
    WHERE "receiptId" = ${receiptId}::uuid
  `);
  const touchedTables = touchedRes.rows.map((r) => r.tableName);
  if (hooks?.acquireLocks) {
    await hooks.acquireLocks(tx, touchedTables);
  }

  const receiptRes = await tx.execute<LoadedReceiptHeader>(sql`
    SELECT "id", "createdAt", "sealedAt", "undoneAt", "entityKind",
           "survivorId", "donorIds", "referenceDigest"
    FROM "WriteReceipt"
    WHERE "id" = ${receiptId}::uuid
    FOR UPDATE
  `);
  const receipt = receiptRes.rows[0];
  if (!receipt || !receipt.sealedAt) {
    throw new Error(`Write receipt not found or not sealed: ${receiptId}`);
  }
  if (receipt.undoneAt !== null) {
    return {
      receiptId,
      alreadyUndone: true,
      restoredRows: 0,
      deletedRows: 0,
      reinsertedRows: 0,
      restoredDecisions: 0,
      appendedDecisions: 0,
      tablesTouched: [],
    };
  }

  const checked = await checkReceiptUndoPlan(tx, receipt, { forUpdate: true });
  if (checked.conflicts.length > 0) {
    throw new WriteReceiptUndoConflictError(receiptId, checked.conflicts);
  }

  const { collapsed, currentRowByPkKey, columnsByTable, decisionPlan } =
    checked;
  const phases = partitionUndoPhases(collapsed, currentRowByPkKey);
  const { restoredRows, deletedRows, reinsertedRows } = await applyUndoPhases(
    tx,
    phases,
    columnsByTable,
    pkColumnsMap(),
  );

  const { snapshotsByTable, undonePairs } = collectRestoredSnapshots(
    collapsed,
    currentRowByPkKey,
  );

  // Restore append-only Decisions (physical rekeys + compensating rows + distinct).
  const { restoredPhysical, appendedDecisions } = await applyDecisionUndo(
    tx,
    decisionPlan,
    undonePairs,
    actor,
  );

  if (hooks?.afterRestore) {
    await hooks.afterRestore(tx, snapshotsByTable);
  }

  await tx.execute(sql`
    UPDATE "WriteReceipt"
    SET "undoneAt" = now()
    WHERE "id" = ${receiptId}::uuid
  `);

  if (
    hooks?.onUndoneAudit &&
    actor &&
    receipt.entityKind &&
    receipt.survivorId
  ) {
    await hooks.onUndoneAudit(tx, {
      receiptId,
      entityKind: receipt.entityKind,
      survivorId: receipt.survivorId,
      donorIds: receipt.donorIds ?? [],
      actor,
    });
  }

  const tablesTouched = [...new Set(collapsed.map((c) => c.tableName))].sort();
  return {
    receiptId,
    alreadyUndone: false,
    restoredRows,
    deletedRows,
    reinsertedRows,
    restoredDecisions: restoredPhysical,
    appendedDecisions,
    tablesTouched,
  };
}
