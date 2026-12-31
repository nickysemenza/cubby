import { createHash } from "node:crypto";

import type { Entity } from "@cubby/schemas/entity";
import { getColumnTable, getTableName, sql } from "drizzle-orm";
import type { PgColumn } from "drizzle-orm/pg-core";

import type { DrizzleTransaction } from "~/server/db";
import { INCOMING_EDGES } from "~/server/db/entity-incoming-edges";
import { textArrayParam } from "~/server/db/helpers/array-param";
import { uuidArrayParam } from "~/server/db/helpers/query";
import type {
  WriteReceiptReferenceDigest,
  WriteReceiptReferenceDigestRow,
  WriteReceiptReferenceDigestTarget,
} from "~/server/db/write-recorder-schema";
import {
  recordedWriteTables,
  writeRecorderIgnoredColumnsByTable,
} from "~/server/db/write-recorder-tables";

type ExecutableTx = Pick<DrizzleTransaction, "execute">;

export function canonicalJsonKey(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJsonKey).join(",")}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>).sort(
    ([a], [b]) => a.localeCompare(b),
  );
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJsonKey(v)}`).join(",")}}`;
}

function hashRow(
  row: Record<string, unknown>,
  ignoredCols: ReadonlySet<string>,
): string {
  const filtered: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(row)) {
    if (k === "updatedAt" || ignoredCols.has(k)) continue;
    filtered[k] = v;
  }
  return createHash("sha256").update(canonicalJsonKey(filtered)).digest("hex");
}

function extractPk(
  row: Record<string, unknown>,
  pkColumns: readonly string[],
): Record<string, unknown> {
  const pk: Record<string, unknown> = {};
  for (const col of pkColumns) {
    pk[col] = row[col] ?? null;
  }
  return pk;
}

/**
 * Compute a deterministic digest of every recorded row referencing any target
 * `(entityKind, entityId)` across `INCOMING_EDGES`. Ignores `updatedAt` and
 * declared `recordSource` derived columns so background refreshes do not
 * create false positives, while edits to surviving lines or newly added
 * referencing rows change the digest and name the exact row.
 */
export async function computeReferenceDigest(
  client: ExecutableTx,
  rawTargets: readonly WriteReceiptReferenceDigestTarget[],
): Promise<WriteReceiptReferenceDigest> {
  const uniqueTargets = new Map<string, WriteReceiptReferenceDigestTarget>();
  for (const target of rawTargets) {
    if (!target.entityKind || !target.entityId) continue;
    uniqueTargets.set(`${target.entityKind}\0${target.entityId}`, target);
  }
  const targets = [...uniqueTargets.values()].sort(
    (a, b) =>
      a.entityKind.localeCompare(b.entityKind) ||
      a.entityId.localeCompare(b.entityId),
  );
  if (targets.length === 0) {
    return { version: 1, targets: [], rows: [] };
  }

  const pkByTable = new Map(
    recordedWriteTables().map(({ table, pkColumns }) => [table, pkColumns]),
  );
  const ignoredByTable = writeRecorderIgnoredColumnsByTable();
  const emptySet = new Set<string>();

  // Group target IDs by entity kind so each incoming edge runs at most one query.
  const idsByKind = new Map<string, string[]>();
  for (const target of targets) {
    const list = idsByKind.get(target.entityKind) ?? [];
    list.push(target.entityId);
    idsByKind.set(target.entityKind, list);
  }

  const rowsByKey = new Map<string, WriteReceiptReferenceDigestRow>();

  for (const [kind, ids] of idsByKind) {
    if (!(kind in INCOMING_EDGES)) continue;
    const edgeMap = INCOMING_EDGES[kind as Entity];
    for (const edge of Object.values(edgeMap)) {
      const col = edge.column as PgColumn;
      const table = getColumnTable(col);
      const tableName = getTableName(table);
      const pkColumns = pkByTable.get(tableName);
      // Skip derived, append-only, operational, and Entity itself (checked directly).
      if (!pkColumns || tableName === "Entity") continue;

      const ignoredCols = ignoredByTable.get(tableName) ?? emptySet;
      const colName = col.name;
      const isUuidCol = col.getSQLType().toLowerCase() === "uuid";
      let whereSql = isUuidCol
        ? sql`t.${sql.identifier(colName)} = ANY(${uuidArrayParam(ids)})`
        : sql`t.${sql.identifier(colName)} = ANY(${textArrayParam(ids)})`;
      if (edge.scope) {
        const scopeCol = edge.scope.column as PgColumn;
        whereSql = sql`${whereSql} AND t.${sql.identifier(scopeCol.name)} = ${edge.scope.value}`;
      }

      const res = await client.execute<{ row: Record<string, unknown> }>(sql`
        SELECT to_jsonb(t) AS row
        FROM ${sql.identifier(tableName)} AS t
        WHERE ${whereSql}
      `);

      for (const { row } of res.rows) {
        const pk = extractPk(row, pkColumns);
        const key = `${tableName}\0${canonicalJsonKey(pk)}`;
        if (rowsByKey.has(key)) continue;
        rowsByKey.set(key, {
          tableName,
          pk,
          hash: hashRow(row, ignoredCols),
        });
      }
    }
  }

  const rows = [...rowsByKey.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([, row]) => row);

  return { version: 1, targets, rows };
}

export type ReferenceDigestDiff = {
  tableName: string;
  pk: Record<string, unknown>;
  reason: "reference_added" | "reference_removed" | "reference_changed";
};

export function diffReferenceDigests(
  expected: WriteReceiptReferenceDigest,
  actual: WriteReceiptReferenceDigest,
): ReferenceDigestDiff[] {
  const expectedMap = new Map<string, WriteReceiptReferenceDigestRow>();
  for (const row of expected.rows) {
    expectedMap.set(`${row.tableName}\0${canonicalJsonKey(row.pk)}`, row);
  }
  const actualMap = new Map<string, WriteReceiptReferenceDigestRow>();
  for (const row of actual.rows) {
    actualMap.set(`${row.tableName}\0${canonicalJsonKey(row.pk)}`, row);
  }

  const diffs: ReferenceDigestDiff[] = [];
  for (const [key, row] of actualMap) {
    const prev = expectedMap.get(key);
    if (!prev) {
      diffs.push({
        tableName: row.tableName,
        pk: row.pk,
        reason: "reference_added",
      });
    } else if (prev.hash !== row.hash) {
      diffs.push({
        tableName: row.tableName,
        pk: row.pk,
        reason: "reference_changed",
      });
    }
  }
  for (const [key, row] of expectedMap) {
    if (!actualMap.has(key)) {
      diffs.push({
        tableName: row.tableName,
        pk: row.pk,
        reason: "reference_removed",
      });
    }
  }
  return diffs;
}
