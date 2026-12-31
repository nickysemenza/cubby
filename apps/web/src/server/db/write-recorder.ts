/**
 * Prototype transaction-scoped write recorder and generic undo.
 *
 * `withWriteReceipt(tx, run)` enables the Postgres row-level write-recorder
 * triggers for the duration of `run` via transaction-local `cubby.write_receipt`.
 * `undoWriteReceipt(tx, receiptId)` collapses each recorded row to its first
 * `before` and last `after` image, checks that live values still equal `after`
 * (ignoring `updatedAt` and declared `recordSource` derived columns), and
 * reverse-applies in an order that vacates partial-unique slots before filling
 * them and respects foreign-key dependencies.
 */
import { sql } from "drizzle-orm";

import type { Database, DrizzleTransaction } from "~/server/db";
import { getDb } from "~/server/db/helpers/core";
import {
  recordedWriteTables,
  writeRecorderIgnoredColumnsByTable,
  writeRecorderTableClassification,
} from "~/server/db/write-recorder-tables";

export type WriteRecorderTx = Database | DrizzleTransaction;

type ExecutableTx = Pick<DrizzleTransaction, "execute">;

function executable(tx: WriteRecorderTx): ExecutableTx {
  return "execute" in tx ? tx : getDb(tx);
}

export type WriteReceiptOp = "INSERT" | "UPDATE" | "DELETE";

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
  firstSeq: number;
  lastSeq: number;
  firstBefore: Record<string, unknown> | null;
  lastAfter: Record<string, unknown> | null;
};

export type UndoConflictMismatch = {
  tableName: string;
  pk: Record<string, unknown>;
  reason: "row_missing" | "row_reappeared" | "column_changed";
  changedColumns?: Array<{
    column: string;
    expected: unknown;
    actual: unknown;
  }>;
};

export class WriteReceiptUndoConflictError extends Error {
  readonly conflicts: readonly UndoConflictMismatch[];

  constructor(receiptId: string, conflicts: readonly UndoConflictMismatch[]) {
    const summary = conflicts
      .slice(0, 5)
      .map(
        (c) =>
          `${c.tableName}(${JSON.stringify(c.pk)}): ${c.reason}${
            c.changedColumns?.length
              ? ` [${c.changedColumns.map((d) => d.column).join(", ")}]`
              : ""
          }`,
      )
      .join("; ");
    super(
      `Cannot undo write receipt ${receiptId}: ${conflicts.length} conflict(s) (${summary})`,
    );
    this.name = "WriteReceiptUndoConflictError";
    this.conflicts = conflicts;
  }
}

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
  tablesTouched: string[];
};

type TableColumnMeta = {
  name: string;
  generated: boolean;
  identityAlways: boolean;
};

function canonicalKey(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map(canonicalKey).join(",")}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>).sort(
    ([a], [b]) => a.localeCompare(b),
  );
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalKey(v)}`).join(",")}}`;
}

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

/** Collapse an ordered sequence of receipt entries into per-row net changes. */
export function collapseWriteReceiptEntries(
  entries: readonly WriteReceiptEntryRow[],
): CollapsedRowChange[] {
  const byRow = new Map<string, CollapsedRowChange>();
  for (const entry of entries) {
    // Append-only, derived, and operational tables are never rewritten.
    if (writeRecorderTableClassification(entry.tableName) !== "recorded") {
      continue;
    }
    const seq = Number(entry.seq);
    const pkKey = `${entry.tableName}\0${canonicalKey(entry.pk)}`;
    const existing = byRow.get(pkKey);
    if (!existing) {
      byRow.set(pkKey, {
        tableName: entry.tableName,
        pk: entry.pk,
        pkKey,
        firstSeq: seq,
        lastSeq: seq,
        firstBefore: entry.before,
        lastAfter: entry.after,
      });
    } else {
      existing.lastSeq = seq;
      existing.lastAfter = entry.after;
    }
  }
  const collapsed: CollapsedRowChange[] = [];
  for (const change of byRow.values()) {
    if (change.firstBefore === null && change.lastAfter === null) continue;
    if (
      change.firstBefore !== null &&
      change.lastAfter !== null &&
      jsonbEqual(change.firstBefore, change.lastAfter)
    ) {
      continue;
    }
    collapsed.push(change);
  }
  return collapsed;
}

/**
 * Enable the transaction-local write recorder for `run`. The caller owns the
 * transaction boundary (e.g. `withTransaction` / `withTransactionDatabase`).
 */
export async function withWriteReceipt<T>(
  tx: WriteRecorderTx,
  run: (tx: WriteRecorderTx) => Promise<T>,
): Promise<WriteReceiptResult<T>> {
  const client = executable(tx);
  const receiptId = crypto.randomUUID();
  const priorRes = await client.execute<{ value: string | null }>(
    sql`SELECT current_setting('cubby.write_receipt', true) AS value`,
  );
  const prior = priorRes.rows[0]?.value ?? "";
  await client.execute(
    sql`INSERT INTO "WriteReceipt" ("id") VALUES (${receiptId}::uuid)`,
  );
  await client.execute(
    sql`SELECT set_config('cubby.write_receipt', ${receiptId}, true)`,
  );
  try {
    const value = await run(tx);
    return { receiptId, value };
  } finally {
    try {
      await client.execute(
        sql`SELECT set_config('cubby.write_receipt', ${prior}, true)`,
      );
    } catch {
      // SILENT: transaction may already be in an aborted state (`25P02`) when `run` throws.
    }
  }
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

function isLiveRow(row: Record<string, unknown>): boolean {
  return !("deletedAt" in row) || row.deletedAt === null;
}

async function applyUpdate(
  client: ExecutableTx,
  tableName: string,
  pk: Record<string, unknown>,
  pkColumns: readonly string[],
  targetRow: Record<string, unknown>,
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
    FROM jsonb_populate_record(NULL::${sql.identifier(tableName)}, ${JSON.stringify(targetRow)}::jsonb) AS r,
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

/**
 * Undo a previously recorded write receipt inside the caller's transaction.
 *
 * 1. Locks the receipt row; returns idempotently if already undone.
 * 2. Collapses entries per `(tableName, pk)` to `(firstBefore, lastAfter)`.
 * 3. Locks every affected row in deterministic order and verifies live columns
 *    still equal `lastAfter` (ignoring `updatedAt`, generated columns, and
 *    declared `recordSource` derived columns).
 * 4. Applies reverse mutations in vacate-before-fill and FK-safe order:
 *    - Phase 1a: live -> soft-deleted updates (vacate live unique slots).
 *    - Phase 1b: live -> live updates not referencing re-inserted PKs (`lastSeq DESC`).
 *    - Phase 1c: pre-clear FK references on soft-deleted rows pointing to Phase 2 deletes.
 *    - Phase 2: DELETE merge-inserted rows (`lastSeq DESC`, children before parents).
 *    - Phase 3: INSERT merge-hard-deleted rows (`firstSeq DESC`, parents before children).
 *    - Phase 3b: live -> live updates that reference a re-inserted Phase 3 PK.
 *    - Phase 4: revival / soft-deleted updates (`lastSeq DESC`).
 */
export async function undoWriteReceipt(
  tx: WriteRecorderTx,
  receiptId: string,
): Promise<UndoWriteReceiptResult> {
  const client = executable(tx);

  const receiptRes = await client.execute<{
    id: string;
    undoneAt: Date | null;
  }>(sql`
    SELECT "id", "undoneAt"
    FROM "WriteReceipt"
    WHERE "id" = ${receiptId}::uuid
    FOR UPDATE
  `);
  const receipt = receiptRes.rows[0];
  if (!receipt) {
    throw new Error(`WriteReceipt ${receiptId} not found.`);
  }
  if (receipt.undoneAt !== null) {
    return {
      receiptId,
      alreadyUndone: true,
      restoredRows: 0,
      deletedRows: 0,
      reinsertedRows: 0,
      tablesTouched: [],
    };
  }

  const entryRes = await client.execute<WriteReceiptEntryRow>(sql`
    SELECT "receiptId", "seq", "tableName", "pk", "op", "before", "after"
    FROM "WriteReceiptEntry"
    WHERE "receiptId" = ${receiptId}::uuid
    ORDER BY "seq" ASC
  `);
  const collapsed = collapseWriteReceiptEntries(entryRes.rows);
  if (collapsed.length === 0) {
    await client.execute(
      sql`UPDATE "WriteReceipt" SET "undoneAt" = now() WHERE "id" = ${receiptId}::uuid`,
    );
    return {
      receiptId,
      alreadyUndone: false,
      restoredRows: 0,
      deletedRows: 0,
      reinsertedRows: 0,
      tablesTouched: [],
    };
  }

  const pkByTable = pkColumnsMap();
  const tablesTouched = [...new Set(collapsed.map((c) => c.tableName))].sort();
  const columnsByTable = await loadTableColumns(client, tablesTouched);
  const ignoredByTable = writeRecorderIgnoredColumnsByTable();

  // Lock and verify every touched row in deterministic order.
  const sortedForLock = [...collapsed].sort((a, b) =>
    a.pkKey.localeCompare(b.pkKey),
  );
  const conflicts: UndoConflictMismatch[] = [];

  for (const change of sortedForLock) {
    const pkColumns = pkByTable.get(change.tableName);
    if (!pkColumns) {
      throw new Error(
        `Missing primary key metadata for "${change.tableName}".`,
      );
    }
    const res = await client.execute<{ row: Record<string, unknown> }>(sql`
      SELECT to_jsonb(t) AS row
      FROM ${sql.identifier(change.tableName)} AS t,
           jsonb_populate_record(NULL::${sql.identifier(change.tableName)}, ${JSON.stringify(change.pk)}::jsonb) AS k
      WHERE ${pkWhereSql(pkColumns)}
      FOR UPDATE OF t
    `);
    const current = res.rows[0]?.row ?? null;

    if (change.lastAfter === null) {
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

    const meta = columnsByTable.get(change.tableName) ?? [];
    const generatedCols = new Set(
      meta.filter((m) => m.generated).map((m) => m.name),
    );
    const derivedIgnored = ignoredByTable.get(change.tableName);
    const changedColumns: NonNullable<UndoConflictMismatch["changedColumns"]> =
      [];

    for (const col of meta) {
      if (generatedCols.has(col.name)) continue;
      if (col.name === "updatedAt") continue;
      if (derivedIgnored?.has(col.name)) continue;
      const expected = change.lastAfter[col.name];
      const actual = current[col.name];
      if (!jsonbEqual(expected, actual)) {
        changedColumns.push({ column: col.name, expected, actual });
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

  if (conflicts.length > 0) {
    throw new WriteReceiptUndoConflictError(receiptId, conflicts);
  }

  // Partition collapsed changes into vacate-before-fill + FK-safe phases.
  const insertsToDelete = collapsed
    .filter((c) => c.firstBefore === null && c.lastAfter !== null)
    .sort((a, b) => b.lastSeq - a.lastSeq);
  const deletesToReinsert = collapsed
    .filter((c) => c.firstBefore !== null && c.lastAfter === null)
    .sort((a, b) => b.firstSeq - a.firstSeq);

  const updates = collapsed.filter(
    (
      c,
    ): c is CollapsedRowChange & {
      firstBefore: Record<string, unknown>;
      lastAfter: Record<string, unknown>;
    } => c.firstBefore !== null && c.lastAfter !== null,
  );

  const deletedPkValues = pkScalarValues(insertsToDelete);
  const reinsertedPkValues = pkScalarValues(deletesToReinsert);

  const liveToDead: typeof updates = [];
  const liveToLiveEarly: typeof updates = [];
  const liveToLiveAfterReinsert: typeof updates = [];
  const revivalUpdates: typeof updates = [];

  for (const u of updates) {
    const afterLive = isLiveRow(u.lastAfter);
    const beforeLive = isLiveRow(u.firstBefore);
    if (afterLive && !beforeLive) {
      liveToDead.push(u);
    } else if (afterLive && beforeLive) {
      if (
        reinsertedPkValues.size > 0 &&
        intersects(rowScalarValues(u.firstBefore), reinsertedPkValues)
      ) {
        liveToLiveAfterReinsert.push(u);
      } else {
        liveToLiveEarly.push(u);
      }
    } else {
      revivalUpdates.push(u);
    }
  }

  liveToDead.sort((a, b) => b.lastSeq - a.lastSeq);
  liveToLiveEarly.sort((a, b) => b.lastSeq - a.lastSeq);
  liveToLiveAfterReinsert.sort((a, b) => b.lastSeq - a.lastSeq);
  revivalUpdates.sort((a, b) => b.lastSeq - a.lastSeq);

  const writableChangedColumns = (
    tableName: string,
    before: Record<string, unknown>,
    after: Record<string, unknown>,
    excludeDeletedAt = false,
  ): string[] => {
    const meta = columnsByTable.get(tableName) ?? [];
    const cols: string[] = [];
    for (const col of meta) {
      if (col.generated) continue;
      if (excludeDeletedAt && col.name === "deletedAt") continue;
      if (!jsonbEqual(before[col.name], after[col.name])) {
        cols.push(col.name);
      }
    }
    return cols;
  };

  // Disable the write recorder while applying undo mutations.
  const priorRes = await client.execute<{ value: string | null }>(
    sql`SELECT current_setting('cubby.write_receipt', true) AS value`,
  );
  const prior = priorRes.rows[0]?.value ?? "";
  if (prior !== "") {
    await client.execute(
      sql`SELECT set_config('cubby.write_receipt', '', true)`,
    );
  }

  try {
    // Phase 1a: live -> soft-deleted (vacates live partial-unique slots).
    for (const u of liveToDead) {
      const cols = writableChangedColumns(
        u.tableName,
        u.firstBefore,
        u.lastAfter,
      );
      await applyUpdate(
        client,
        u.tableName,
        u.pk,
        pkByTable.get(u.tableName)!,
        u.firstBefore,
        cols,
      );
    }

    // Phase 1b: live -> live updates (vacates live unique slots & drops FKs to Phase 2 deletes).
    for (const u of liveToLiveEarly) {
      const cols = writableChangedColumns(
        u.tableName,
        u.firstBefore,
        u.lastAfter,
      );
      await applyUpdate(
        client,
        u.tableName,
        u.pk,
        pkByTable.get(u.tableName)!,
        u.firstBefore,
        cols,
      );
    }

    // Phase 1c: pre-clear non-deletedAt FK columns on soft-deleted rows that point to Phase 2 deletes.
    if (deletedPkValues.size > 0) {
      for (const u of revivalUpdates) {
        if (!intersects(rowScalarValues(u.lastAfter), deletedPkValues))
          continue;
        const cols = writableChangedColumns(
          u.tableName,
          u.firstBefore,
          u.lastAfter,
          true,
        );
        await applyUpdate(
          client,
          u.tableName,
          u.pk,
          pkByTable.get(u.tableName)!,
          u.firstBefore,
          cols,
        );
      }
    }

    // Phase 2: DELETE rows inserted by the merge (children before parents).
    for (const d of insertsToDelete) {
      await applyDelete(client, d.tableName, d.pk, pkByTable.get(d.tableName)!);
    }

    // Phase 3: RE-INSERT rows hard-deleted by the merge (parents before children).
    for (const ins of deletesToReinsert) {
      const meta = columnsByTable.get(ins.tableName) ?? [];
      const writable = meta.filter((m) => !m.generated).map((m) => m.name);
      const hasIdentityAlways = meta.some((m) => m.identityAlways);
      await applyInsert(
        client,
        ins.tableName,
        ins.firstBefore!,
        writable,
        hasIdentityAlways,
      );
    }

    // Phase 3b: live -> live updates whose before-image referenced a re-inserted Phase 3 PK.
    for (const u of liveToLiveAfterReinsert) {
      const cols = writableChangedColumns(
        u.tableName,
        u.firstBefore,
        u.lastAfter,
      );
      await applyUpdate(
        client,
        u.tableName,
        u.pk,
        pkByTable.get(u.tableName)!,
        u.firstBefore,
        cols,
      );
    }

    // Phase 4: Revival / soft-deleted updates (re-fills vacated partial-unique slots).
    for (const u of revivalUpdates) {
      const cols = writableChangedColumns(
        u.tableName,
        u.firstBefore,
        u.lastAfter,
      );
      await applyUpdate(
        client,
        u.tableName,
        u.pk,
        pkByTable.get(u.tableName)!,
        u.firstBefore,
        cols,
      );
    }

    await client.execute(
      sql`UPDATE "WriteReceipt" SET "undoneAt" = now() WHERE "id" = ${receiptId}::uuid`,
    );
  } finally {
    if (prior !== "") {
      try {
        await client.execute(
          sql`SELECT set_config('cubby.write_receipt', ${prior}, true)`,
        );
      } catch {
        // SILENT: transaction may already be in an aborted state (`25P02`) on undo failure.
      }
    }
  }

  return {
    receiptId,
    alreadyUndone: false,
    restoredRows: updates.length,
    deletedRows: insertsToDelete.length,
    reinsertedRows: deletesToReinsert.length,
    tablesTouched,
  };
}
