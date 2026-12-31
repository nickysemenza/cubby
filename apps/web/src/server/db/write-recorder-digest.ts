/**
 * SQL-native reference and column-dependent digest for the write recorder.
 * Computes SHA-256 digests natively inside PostgreSQL (zero row values in JS)
 * while distinguishing SQL `NULL` from JSON `null` and preserving >2^53 ints.
 */
import type { Entity } from "@cubby/schemas/entity";
import { getColumnTable, getTableName, sql, type SQL } from "drizzle-orm";
import type { PgColumn } from "drizzle-orm/pg-core";

import type { DrizzleTransaction } from "~/server/db";
import { INCOMING_EDGES } from "~/server/db/entity-incoming-edges";
import { textArrayParam } from "~/server/db/helpers/array-param";
import { uuidArrayParam } from "~/server/db/helpers/query";
import type {
  WriteReceiptDependentScope,
  WriteReceiptReferenceDigest,
  WriteReceiptReferenceDigestRow,
  WriteReceiptReferenceDigestTarget,
} from "~/server/db/write-recorder-schema";
import {
  type RecordedWriteTable,
  tableNameForEntityKind,
  writeRecorderTableRoster,
} from "~/server/db/write-recorder-tables";

type ExecutableTx = Pick<DrizzleTransaction, "execute">;

/** Declared referencing edges targeting a key column other than UUID `id`. */
const NON_ID_TARGET_DEPENDENCIES: Readonly<
  Partial<
    Record<
      Entity,
      readonly {
        tableName: string;
        columnName: string;
        targetTable: string;
        targetKeyColumn: string;
      }[]
    >
  >
> = {
  financialTransaction: [
    {
      tableName: "Expense",
      columnName: "bookingTransactionCode",
      targetTable: "FinancialTransaction",
      targetKeyColumn: "shortcode",
    },
  ],
};

/** Declared dependent rows watched only when specific columns change on a recorded parent. */
export const COLUMN_TRIGGERED_DEPENDENTS: Readonly<
  Record<
    string,
    {
      triggerColumns: readonly string[];
      dependents: readonly {
        tableName: string;
        whereForParentIds: (parentIds: readonly string[]) => SQL;
      }[];
    }
  >
> = {
  InventoryEntry: {
    triggerColumns: ["amountValue", "amountUnit", "deletedAt"],
    dependents: [
      {
        tableName: "InventoryStockCare",
        whereForParentIds: (ids) =>
          sql`t."inventoryEntryId" = ANY(${uuidArrayParam(ids)})`,
      },
      {
        tableName: "InventoryTagTask",
        whereForParentIds: (ids) =>
          sql`t."inventoryEntryId" = ANY(${uuidArrayParam(ids)})`,
      },
      {
        tableName: "Task",
        whereForParentIds: (ids) =>
          sql`t.id IN (SELECT l."taskId" FROM "InventoryTagTask" l WHERE l."inventoryEntryId" = ANY(${uuidArrayParam(ids)}))`,
      },
    ],
  },
};

function sqlRowDigestParts(spec: RecordedWriteTable) {
  const pkKeySql = sql`jsonb_build_object(${sql.join(
    spec.pkColumns.flatMap((col) => [
      sql`${col}::text`,
      sql`t.${sql.identifier(col)}`,
    ]),
    sql`, `,
  )})::text`;
  const entityIdSql =
    spec.pkColumns.length === 1 &&
    spec.pkColumns[0] === "id" &&
    spec.columnsByName.get("id")?.sqlType === "uuid"
      ? sql`t.id::text`
      : sql`NULL::text`;
  const ignored = [...spec.ignoredForDigest].sort();
  const stripped =
    ignored.length > 0
      ? sql`(to_jsonb(t) - ${textArrayParam(ignored)})`
      : sql`to_jsonb(t)`;
  const checkedJson = spec.jsonColumns.filter(
    (c) => !spec.ignoredForDigest.has(c),
  );
  const payload =
    checkedJson.length > 0
      ? sql`${stripped}::text || '|' || jsonb_build_array(${sql.join(
          checkedJson.map((c) => sql`(t.${sql.identifier(c)} IS NULL)`),
          sql`, `,
        )})::text`
      : sql`${stripped}::text`;
  const hashSql = sql`encode(sha256(convert_to(${payload}, 'UTF8')), 'hex')`;
  const orderBySql = sql.join(
    spec.pkColumns.map((col) => sql`t.${sql.identifier(col)} ASC`),
    sql`, `,
  );
  return { pkKeySql, entityIdSql, hashSql, orderBySql };
}

export async function computeReferenceDigest(
  client: ExecutableTx,
  rawTargets: readonly WriteReceiptReferenceDigestTarget[],
  rawDependentScopes: readonly WriteReceiptDependentScope[] = [],
  options: { forUpdate?: boolean } = {},
): Promise<WriteReceiptReferenceDigest> {
  const targets = [
    ...new Map(
      rawTargets
        .filter((t) => t.entityKind && t.entityId)
        .map((t) => [`${t.entityKind}\0${t.entityId}`, t] as const),
    ).values(),
  ].sort(
    (a, b) =>
      a.entityKind.localeCompare(b.entityKind) ||
      a.entityId.localeCompare(b.entityId),
  );

  const scopesMap = new Map<string, Set<string>>();
  for (const s of rawDependentScopes) {
    if (!s.parentTable || s.parentIds.length === 0) continue;
    const set = scopesMap.get(s.parentTable) ?? new Set<string>();
    for (const id of s.parentIds) if (id) set.add(id);
    scopesMap.set(s.parentTable, set);
  }
  const dependentScopes: WriteReceiptDependentScope[] = [...scopesMap.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([parentTable, ids]) => ({ parentTable, parentIds: [...ids].sort() }));

  if (targets.length === 0 && dependentScopes.length === 0) {
    return { version: 1, targets: [], dependentScopes: [], rows: [] };
  }

  const roster = writeRecorderTableRoster();
  const plans: Array<{
    tableName: string;
    spec: RecordedWriteTable;
    whereSql: SQL;
  }> = [];
  const idsByKind = new Map<string, string[]>();
  for (const t of targets) {
    const list = idsByKind.get(t.entityKind) ?? [];
    list.push(t.entityId);
    idsByKind.set(t.entityKind, list);
  }

  for (const [kind, ids] of [...idsByKind.entries()].sort(([a], [b]) =>
    a.localeCompare(b),
  )) {
    // Hash each target entity's own payload row (stripping ignored/freshness
    // columns) so post-merge edits to columns the merge itself didn't change
    // (e.g. survivor notes when the merge only touched updatedAt) refuse undo.
    const ownTable = tableNameForEntityKind(kind);
    if (ownTable) {
      const ownSpec = roster.get(ownTable);
      if (ownSpec && ownSpec.mode === "recorded") {
        plans.push({
          tableName: ownTable,
          spec: ownSpec,
          whereSql: sql`t.id = ANY(${uuidArrayParam(ids)})`,
        });
      }
    }
    if (kind in INCOMING_EDGES) {
      for (const edge of Object.values(INCOMING_EDGES[kind as Entity])) {
        const col = edge.column as PgColumn;
        const tableName = getTableName(getColumnTable(col));
        const spec = roster.get(tableName);
        if (!spec || spec.mode !== "recorded" || tableName === "Entity")
          continue;
        let whereSql =
          col.getSQLType().toLowerCase() === "uuid"
            ? sql`t.${sql.identifier(col.name)} = ANY(${uuidArrayParam(ids)})`
            : sql`t.${sql.identifier(col.name)} = ANY(${textArrayParam(ids)})`;
        if (edge.scope) {
          whereSql = sql`${whereSql} AND t.${sql.identifier((edge.scope.column as PgColumn).name)} = ${edge.scope.value}`;
        }
        plans.push({ tableName, spec, whereSql });
      }
    }
    for (const dep of NON_ID_TARGET_DEPENDENCIES[kind as Entity] ?? []) {
      const spec = roster.get(dep.tableName);
      if (!spec || spec.mode !== "recorded") continue;
      plans.push({
        tableName: dep.tableName,
        spec,
        whereSql: sql`t.${sql.identifier(dep.columnName)} IN (
          SELECT target.${sql.identifier(dep.targetKeyColumn)}
          FROM ${sql.identifier(dep.targetTable)} AS target
          WHERE target.id = ANY(${uuidArrayParam(ids)}) AND target.${sql.identifier(dep.targetKeyColumn)} IS NOT NULL
        )`,
      });
    }
  }

  for (const scope of dependentScopes) {
    for (const dep of COLUMN_TRIGGERED_DEPENDENTS[scope.parentTable]
      ?.dependents ?? []) {
      const spec = roster.get(dep.tableName);
      if (spec?.mode === "recorded") {
        plans.push({
          tableName: dep.tableName,
          spec,
          whereSql: dep.whereForParentIds(scope.parentIds),
        });
      }
    }
  }

  plans.sort((a, b) => a.tableName.localeCompare(b.tableName));
  const lockSql = options.forUpdate ? sql`FOR UPDATE OF t` : sql``;
  const rowsByKey = new Map<string, WriteReceiptReferenceDigestRow>();

  for (const plan of plans) {
    const { pkKeySql, entityIdSql, hashSql, orderBySql } = sqlRowDigestParts(
      plan.spec,
    );
    const res = await client.execute<{
      pkKey: string;
      entityId: string | null;
      hash: string;
    }>(sql`
      SELECT ${pkKeySql} AS "pkKey", ${entityIdSql} AS "entityId", ${hashSql} AS hash
      FROM ${sql.identifier(plan.tableName)} AS t
      WHERE ${plan.whereSql} ORDER BY ${orderBySql} ${lockSql}
    `);
    for (const row of res.rows) {
      const key = `${plan.tableName}\0${row.pkKey}`;
      if (!rowsByKey.has(key)) {
        rowsByKey.set(key, {
          tableName: plan.tableName,
          pkKey: row.pkKey,
          ...(row.entityId ? { entityId: row.entityId } : {}),
          hash: row.hash,
        });
      }
    }
  }

  return {
    version: 1,
    targets,
    dependentScopes,
    rows: [...rowsByKey.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([, row]) => row),
  };
}

export type ReferenceDigestDiff = {
  tableName: string;
  pkKey: string;
  entityId: string | null;
  reason: "reference_added" | "reference_removed" | "reference_changed";
};

export function diffReferenceDigests(
  expected: WriteReceiptReferenceDigest,
  actual: WriteReceiptReferenceDigest,
): ReferenceDigestDiff[] {
  const expMap = new Map(
    expected.rows.map((r) => [`${r.tableName}\0${r.pkKey}`, r]),
  );
  const actMap = new Map(
    actual.rows.map((r) => [`${r.tableName}\0${r.pkKey}`, r]),
  );
  const diffs: ReferenceDigestDiff[] = [];
  const push = (
    row: WriteReceiptReferenceDigestRow,
    reason: ReferenceDigestDiff["reason"],
  ) =>
    diffs.push({
      tableName: row.tableName,
      pkKey: row.pkKey,
      entityId: row.entityId ?? null,
      reason,
    });
  for (const [k, row] of actMap) {
    const prev = expMap.get(k);
    if (!prev || prev.hash !== row.hash) {
      push(row, prev ? "reference_changed" : "reference_added");
    }
  }
  for (const [k, row] of expMap) {
    if (!actMap.has(k)) push(row, "reference_removed");
  }
  return diffs;
}
