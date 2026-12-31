import type { ActorContext } from "@cubby/schemas/context";
import { sql } from "drizzle-orm";

import type { Database } from "~/server/db";
import { getDb } from "~/server/db/helpers/core";
import type { UndoWriteReceiptResult } from "~/server/db/write-recorder";
import {
  WRITE_RECORDER_INTERNAL_TABLES,
  writeRecorderTableClassification,
  type WriteRecorderTableClass,
} from "~/server/db/write-recorder-tables";
import { entityKindLiveCountsSql } from "~/server/entity-kernel/repo/entity-identity-writer";
import {
  runLatestUndoableMerge,
  runUndoMerge,
} from "~/server/generic/merge/operations/merge-undo.server";

const EXCLUDED_SNAPSHOT_TABLES = new Set<string>([
  ...WRITE_RECORDER_INTERNAL_TABLES,
  "__drizzle_migrations",
]);

type TableDiff = {
  tableName: string;
  classification: WriteRecorderTableClass | "internal" | "unclassified";
  addedCount: number;
  removedCount: number;
  sampleAdded: string[];
  sampleRemoved: string[];
};

export type DatabaseDiffReport = {
  unexplained: TableDiff[];
  explained: TableDiff[];
};

export type ReceiptStats = {
  receiptId: string;
  rawEntryCount: number;
  payloadBytes: number;
  tablesRecorded: string[];
};

export type RecordedMergeOracleReport<T> = {
  mergeResult: T;
  receiptStats: ReceiptStats;
  undoResult: UndoWriteReceiptResult;
  diff: DatabaseDiffReport;
  entityKindCountDiff: Record<string, { before: number; after: number }>;
};

function canonicalRowString(row: unknown): string {
  if (row === null || typeof row !== "object") return JSON.stringify(row);
  if (Array.isArray(row)) {
    return `[${row.map(canonicalRowString).join(",")}]`;
  }
  const entries = Object.entries(row as Record<string, unknown>).sort(
    ([a], [b]) => a.localeCompare(b),
  );
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalRowString(v)}`).join(",")}}`;
}

/** Snapshot every public table (excluding internal write-receipt tables). */
export async function snapshotAllPublicTables(
  db: Database,
): Promise<Map<string, string[]>> {
  const client = getDb(db);
  const { rows: tableRows } = await client.execute<{ tablename: string }>(sql`
    SELECT tablename
    FROM pg_tables
    WHERE schemaname = 'public'
    ORDER BY tablename
  `);
  const snapshot = new Map<string, string[]>();
  for (const { tablename } of tableRows) {
    if (EXCLUDED_SNAPSHOT_TABLES.has(tablename)) continue;
    const { rows } = await client.execute<{ row: Record<string, unknown> }>(
      sql`SELECT to_jsonb(t) AS row FROM ${sql.identifier(tablename)} t`,
    );
    const serialized = rows.map((r) => canonicalRowString(r.row)).sort();
    snapshot.set(tablename, serialized);
  }
  return snapshot;
}

/** Multiset diff between two sorted arrays of canonical row strings. */
function diffSortedArrays(
  before: readonly string[],
  after: readonly string[],
): { added: string[]; removed: string[] } {
  const added: string[] = [];
  const removed: string[] = [];
  let i = 0;
  let j = 0;
  while (i < before.length && j < after.length) {
    const b = before[i]!;
    const a = after[j]!;
    if (b === a) {
      i++;
      j++;
    } else if (b < a) {
      removed.push(b);
      i++;
    } else {
      added.push(a);
      j++;
    }
  }
  while (i < before.length) removed.push(before[i++]!);
  while (j < after.length) added.push(after[j++]!);
  return { added, removed };
}

export function diffDatabaseSnapshots(
  before: ReadonlyMap<string, readonly string[]>,
  after: ReadonlyMap<string, readonly string[]>,
): DatabaseDiffReport {
  const allTables = new Set([...before.keys(), ...after.keys()]);
  const unexplained: TableDiff[] = [];
  const explained: TableDiff[] = [];

  for (const tableName of [...allTables].sort()) {
    const b = before.get(tableName) ?? [];
    const a = after.get(tableName) ?? [];
    if (b.length === a.length && b.every((val, idx) => val === a[idx])) {
      continue;
    }
    const { added, removed } = diffSortedArrays(b, a);
    if (added.length === 0 && removed.length === 0) continue;
    const classification =
      writeRecorderTableClassification(tableName) ?? "unclassified";
    const diff: TableDiff = {
      tableName,
      classification,
      addedCount: added.length,
      removedCount: removed.length,
      sampleAdded: added.slice(0, 2),
      sampleRemoved: removed.slice(0, 2),
    };
    if (classification === "recorded" || classification === "unclassified") {
      unexplained.push(diff);
    } else {
      explained.push(diff);
    }
  }

  return { unexplained, explained };
}

async function readEntityKindCounts(
  db: Database,
): Promise<Record<string, number>> {
  const { rows } = await getDb(db).execute<{ kind: string; n: number }>(
    entityKindLiveCountsSql,
  );
  return Object.fromEntries(rows.map((r) => [r.kind, Number(r.n)]));
}

function diffCounts(
  countsBefore: Record<string, number>,
  countsAfter: Record<string, number>,
): Record<string, { before: number; after: number }> {
  const out: Record<string, { before: number; after: number }> = {};
  const allKinds = new Set([
    ...Object.keys(countsBefore),
    ...Object.keys(countsAfter),
  ]);
  for (const kind of [...allKinds].sort()) {
    const b = countsBefore[kind] ?? 0;
    const a = countsAfter[kind] ?? 0;
    if (b !== a) out[kind] = { before: b, after: a };
  }
  return out;
}

export async function readReceiptStats(
  db: Database,
  receiptId: string,
): Promise<ReceiptStats> {
  const { rows } = await getDb(db).execute<{
    rawEntryCount: string;
    payloadBytes: string;
    tablesRecorded: string[] | null;
  }>(sql`
    SELECT
      count(*)::text AS "rawEntryCount",
      coalesce(sum(pg_column_size("before") + pg_column_size("after") + pg_column_size("pk")), 0)::text AS "payloadBytes",
      array_agg(DISTINCT "tableName" ORDER BY "tableName") AS "tablesRecorded"
    FROM "WriteReceiptEntry"
    WHERE "receiptId" = ${receiptId}::uuid
  `);
  const row = rows[0];
  return {
    receiptId,
    rawEntryCount: Number(row?.rawEntryCount ?? 0),
    payloadBytes: Number(row?.payloadBytes ?? 0),
    tablesRecorded: row?.tablesRecorded ?? [],
  };
}

/**
 * Whole-database oracle for production wired merge paths:
 * snapshot every table -> run wired merge directly -> read receipt via
 * `latestUndoableMerge` -> undo via `undoMerge` -> snapshot and diff.
 */
export async function runWiredMergeAndUndo<T>(
  db: Database,
  target: { survivorCode: string; actor: ActorContext },
  mergeFn: () => Promise<T>,
): Promise<RecordedMergeOracleReport<T>> {
  const before = await snapshotAllPublicTables(db);
  const countsBefore = await readEntityKindCounts(db);

  const mergeResult = await mergeFn();

  const inspection = await runLatestUndoableMerge(db, {
    id: target.survivorCode,
  });
  if (inspection.status !== "undoable") {
    throw new Error(
      `Expected undoable merge for ${target.survivorCode}, got ${inspection.status}: ${"reason" in inspection ? inspection.reason : ""}`,
    );
  }
  const receiptId = inspection.receiptId;
  const receiptStats = await readReceiptStats(db, receiptId);

  const undoOut = await runUndoMerge(
    db,
    { id: target.survivorCode, receiptId },
    target.actor,
  );
  if (undoOut.status !== "undone") {
    throw new Error(
      `Expected undone status for ${target.survivorCode} (${receiptId}), got ${undoOut.status}: ${undoOut.reason}`,
    );
  }

  const after = await snapshotAllPublicTables(db);
  const countsAfter = await readEntityKindCounts(db);
  const diff = diffDatabaseSnapshots(before, after);

  return {
    mergeResult,
    receiptStats,
    undoResult: {
      receiptId: undoOut.receiptId,
      alreadyUndone: undoOut.alreadyUndone,
      restoredRows: undoOut.restoredRows,
      deletedRows: undoOut.deletedRows,
      reinsertedRows: undoOut.reinsertedRows,
      restoredDecisions: undoOut.restoredDecisions,
      appendedDecisions: undoOut.appendedDecisions,
      tablesTouched: receiptStats.tablesRecorded,
    },
    diff,
    entityKindCountDiff: diffCounts(countsBefore, countsAfter),
  };
}
