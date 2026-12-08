import { FIELDS_SCOPE } from "@cubby/schemas/kernel/capability";
import { getTableColumns, getTableName, sql, type SQL } from "drizzle-orm";
import type { PgTable } from "drizzle-orm/pg-core";

import type { Database } from "~/server/db/database";
import { textArrayParam } from "~/server/db/helpers/array-param";
import { notDeleted } from "~/server/db/helpers/predicates";
import { activeRecordKeySql } from "~/server/db/helpers/record-key";
import { repositoryQueries } from "~/server/db/repository-access.boundary";

import { recordEntity } from "./compute";
import { markDirty } from "./dirty";
import { admitHouseholdGate, anyGateHeld } from "./gate";
import { recordOwnerKeys } from "./keys";
import { idColumn } from "./reads";
import { isBindingWrite, type KernelRegistry } from "./registry";
import { wakeAfterCommit } from "./wake";

/** Each owned record entity's table, once, across every non-`fields` scope (as `loadOwned` reads them). */
const ownedTargets = (registry: KernelRegistry) => {
  const tables = new Map<string, PgTable>();
  for (const reconciler of registry.reconcilers.values())
    if (reconciler.scope !== FIELDS_SCOPE)
      for (const target of reconciler.writes)
        if (!isBindingWrite(target) && !tables.has(recordEntity(target)))
          tables.set(recordEntity(target), target.table);
  return tables;
};

/**
 * Settle the active non-`fields` `RecordKey`s whose record is removed (missing
 * or soft-deleted), and dirty their scopes. A record merged into a live
 * survivor (`Entity.mergedIntoId`) follows it and is marked merged, as a
 * kernel merge leaves an absorbed scope's key; any other removed record's key
 * is rejected, as the scope's own next visit would reject it. Either way the
 * scope stops writing a record a member removed, and no active key is left on
 * a dead row.
 *
 * A member removal or merge passes the removed `ids` of one entity; the
 * kernel's own apply settles its keys itself (`mergeRecords`, removal
 * deletes), so a call inside one is a no-op. A sweep omits `ids` and settles
 * at most `limit` dead keys. Returns how many keys it settled.
 */
export async function settleDeadRecordKeys(
  tx: Database,
  registry: KernelRegistry,
  filter: { entity: string; ids: readonly string[] } | { limit: number },
): Promise<number> {
  if ("ids" in filter && !filter.ids.length) return 0;
  const branches: SQL[] = [];
  for (const [entity, table] of ownedTargets(registry)) {
    if ("entity" in filter && entity !== filter.entity) continue;
    const live: SQL = getTableColumns(table).deletedAt
      ? sql`AND ${notDeleted("t")}`
      : sql``;
    branches.push(sql`(
      -- includes-deleted: a key is dead when no live row of its record remains.
      SELECT rk."scopeKind", rk."scopeKey", rk.entity, rk."naturalKey", rk."entityId"
      FROM "RecordKey" rk
      WHERE rk."scopeKind" <> ${FIELDS_SCOPE} AND rk.entity = ${entity}
        AND ${activeRecordKeySql("rk")}
        ${"ids" in filter ? sql`AND rk."entityId"::text = ANY(${textArrayParam(filter.ids)})` : sql``}
        AND NOT EXISTS (SELECT 1 FROM ${sql.identifier(getTableName(table))} t
          WHERE t.${sql.identifier(idColumn(table).name)} = rk."entityId" ${live}))`);
  }
  if (!branches.length) return 0;
  const q = repositoryQueries(tx);
  // The gate before the RecordKey rows, the order a kernel apply takes them in.
  if (!anyGateHeld(q)) await admitHouseholdGate(q);
  const { rows } = await q.execute<{
    scopeKind: string;
    scopeKey: string;
    entity: string;
    entityId: string;
    fromId: string;
  }>(sql`
    UPDATE "RecordKey" k SET
      "entityId" = coalesce(dead.survivor, k."entityId"),
      "mergedAt" = CASE WHEN dead.survivor IS NOT NULL THEN now() END,
      "rejectedAt" = CASE WHEN dead.survivor IS NULL THEN now() END
    FROM (
      SELECT dead.*, (
        -- includes-deleted: the absorbed identity is a tombstone; its survivor must be live.
        SELECT survivor.id FROM "Entity" absorbed
        JOIN "Entity" survivor ON survivor.id = absorbed."mergedIntoId"
        WHERE absorbed.id = dead."entityId"
          AND ${notDeleted("survivor")} AND survivor."mergedIntoId" IS NULL
      ) AS survivor
      FROM (${sql.join(branches, sql` UNION ALL `)}) dead
      ${"limit" in filter ? sql`LIMIT ${filter.limit}` : sql``}
    ) dead
    WHERE (k."scopeKind", k."scopeKey", k.entity, k."naturalKey")
      = (dead."scopeKind", dead."scopeKey", dead.entity, dead."naturalKey")
    RETURNING k."scopeKind", k."scopeKey", k.entity,
      k."entityId"::text AS "entityId", dead."entityId"::text AS "fromId"`);
  if (!rows.length) return 0;
  const scopes = [
    ...new Map(
      rows.map((row) => [
        `${row.scopeKind}\u0000${row.scopeKey}`,
        { kind: row.scopeKind, key: row.scopeKey },
      ]),
    ).values(),
  ];
  const dirtied = await markDirty(q, registry, {
    keys: [
      ...recordOwnerKeys(rows),
      ...recordOwnerKeys(rows.map((row) => ({ ...row, entityId: row.fromId }))),
    ],
    discovers: scopes,
    reason: "record-removed",
  });
  if (dirtied.count) await wakeAfterCommit(tx, dirtied);
  return rows.length;
}
