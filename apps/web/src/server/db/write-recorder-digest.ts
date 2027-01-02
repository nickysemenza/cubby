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

type TableDigestPlan = { spec: RecordedWriteTable; whereClauses: SQL[] };

function normalizeReferenceDigestTargets(
  rawTargets: readonly WriteReceiptReferenceDigestTarget[],
): WriteReceiptReferenceDigestTarget[] {
  return [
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
}

function normalizeDependentScopes(
  rawDependentScopes: readonly WriteReceiptDependentScope[],
): WriteReceiptDependentScope[] {
  const scopesMap = new Map<string, Set<string>>();
  for (const s of rawDependentScopes) {
    if (!s.parentTable || s.parentIds.length === 0) continue;
    const set = scopesMap.get(s.parentTable) ?? new Set<string>();
    for (const id of s.parentIds) if (id) set.add(id);
    scopesMap.set(s.parentTable, set);
  }
  return [...scopesMap.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([parentTable, ids]) => ({ parentTable, parentIds: [...ids].sort() }));
}

function addIncomingEdgePlans(
  kind: Entity,
  ids: readonly string[],
  roster: ReadonlyMap<string, RecordedWriteTable>,
  addPlan: (tableName: string, spec: RecordedWriteTable, whereSql: SQL) => void,
): void {
  for (const edge of Object.values(INCOMING_EDGES[kind])) {
    const col = edge.column as PgColumn;
    const tableName = getTableName(getColumnTable(col));
    const spec = roster.get(tableName);
    if (!spec || spec.mode !== "recorded" || tableName === "Entity") continue;
    let whereSql =
      col.getSQLType().toLowerCase() === "uuid"
        ? sql`t.${sql.identifier(col.name)} = ANY(${uuidArrayParam(ids)})`
        : sql`t.${sql.identifier(col.name)} = ANY(${textArrayParam(ids)})`;
    if (edge.scope) {
      whereSql = sql`${whereSql} AND t.${sql.identifier((edge.scope.column as PgColumn).name)} = ${edge.scope.value}`;
    }
    addPlan(tableName, spec, whereSql);
  }
}

function addNonIdDependencyPlans(
  kind: Entity,
  ids: readonly string[],
  roster: ReadonlyMap<string, RecordedWriteTable>,
  addPlan: (tableName: string, spec: RecordedWriteTable, whereSql: SQL) => void,
): void {
  for (const dep of NON_ID_TARGET_DEPENDENCIES[kind] ?? []) {
    const spec = roster.get(dep.tableName);
    if (!spec || spec.mode !== "recorded") continue;
    addPlan(
      dep.tableName,
      spec,
      sql`t.${sql.identifier(dep.columnName)} IN (
        SELECT target.${sql.identifier(dep.targetKeyColumn)}
        FROM ${sql.identifier(dep.targetTable)} AS target
        WHERE target.id = ANY(${uuidArrayParam(ids)}) AND target.${sql.identifier(dep.targetKeyColumn)} IS NOT NULL
      )`,
    );
  }
}

function collectEntityTargetPlans(
  targets: readonly WriteReceiptReferenceDigestTarget[],
  roster: ReadonlyMap<string, RecordedWriteTable>,
  addPlan: (tableName: string, spec: RecordedWriteTable, whereSql: SQL) => void,
): void {
  const idsByKind = new Map<string, string[]>();
  for (const t of targets) {
    const list = idsByKind.get(t.entityKind) ?? [];
    list.push(t.entityId);
    idsByKind.set(t.entityKind, list);
  }
  for (const [kind, ids] of [...idsByKind.entries()].sort(([a], [b]) =>
    a.localeCompare(b),
  )) {
    if (kind in INCOMING_EDGES) {
      addIncomingEdgePlans(kind as Entity, ids, roster, addPlan);
    }
    addNonIdDependencyPlans(kind as Entity, ids, roster, addPlan);
  }
}

function collectDependentScopePlans(
  dependentScopes: readonly WriteReceiptDependentScope[],
  roster: ReadonlyMap<string, RecordedWriteTable>,
  addPlan: (tableName: string, spec: RecordedWriteTable, whereSql: SQL) => void,
): void {
  for (const scope of dependentScopes) {
    for (const dep of COLUMN_TRIGGERED_DEPENDENTS[scope.parentTable]
      ?.dependents ?? []) {
      const spec = roster.get(dep.tableName);
      if (spec?.mode === "recorded") {
        addPlan(dep.tableName, spec, dep.whereForParentIds(scope.parentIds));
      }
    }
  }
}

async function queryTableReferenceDigestRows(
  client: ExecutableTx,
  tableName: string,
  plan: TableDigestPlan,
  lockSql: SQL,
  rowsByKey: Map<string, WriteReceiptReferenceDigestRow>,
): Promise<void> {
  const { pkKeySql, entityIdSql, hashSql, orderBySql } = sqlRowDigestParts(
    plan.spec,
  );
  const combinedWhere =
    plan.whereClauses.length === 1
      ? plan.whereClauses[0]!
      : sql.join(
          plan.whereClauses.map((clause) => sql`(${clause})`),
          sql` OR `,
        );
  const res = await client.execute<{
    pkKey: string;
    entityId: string | null;
    hash: string;
  }>(sql`
    SELECT ${pkKeySql} AS "pkKey", ${entityIdSql} AS "entityId", ${hashSql} AS hash
    FROM ${sql.identifier(tableName)} AS t
    WHERE ${combinedWhere} ORDER BY ${orderBySql} ${lockSql}
  `);
  for (const row of res.rows) {
    const key = `${tableName}\0${row.pkKey}`;
    if (!rowsByKey.has(key)) {
      rowsByKey.set(key, {
        tableName,
        pkKey: row.pkKey,
        ...(row.entityId ? { entityId: row.entityId } : {}),
        hash: row.hash,
      });
    }
  }
}

export async function computeReferenceDigest(
  client: ExecutableTx,
  rawTargets: readonly WriteReceiptReferenceDigestTarget[],
  rawDependentScopes: readonly WriteReceiptDependentScope[] = [],
  options: { forUpdate?: boolean } = {},
): Promise<WriteReceiptReferenceDigest> {
  const targets = normalizeReferenceDigestTargets(rawTargets);
  const dependentScopes = normalizeDependentScopes(rawDependentScopes);

  if (targets.length === 0 && dependentScopes.length === 0) {
    return { version: 1, targets: [], dependentScopes: [], rows: [] };
  }

  const roster = writeRecorderTableRoster();
  const plansByTable = new Map<string, TableDigestPlan>();
  const addPlan = (
    tableName: string,
    spec: RecordedWriteTable,
    whereSql: SQL,
  ) => {
    const existing = plansByTable.get(tableName);
    if (existing) existing.whereClauses.push(whereSql);
    else plansByTable.set(tableName, { spec, whereClauses: [whereSql] });
  };

  collectEntityTargetPlans(targets, roster, addPlan);
  collectDependentScopePlans(dependentScopes, roster, addPlan);

  const tablePlans = [...plansByTable.entries()].sort(([a], [b]) =>
    a.localeCompare(b),
  );
  const lockSql = options.forUpdate ? sql`FOR UPDATE OF t` : sql``;
  const rowsByKey = new Map<string, WriteReceiptReferenceDigestRow>();

  for (const [tableName, plan] of tablePlans) {
    await queryTableReferenceDigestRows(
      client,
      tableName,
      plan,
      lockSql,
      rowsByKey,
    );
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

type ReferenceDigestDiff = {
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
