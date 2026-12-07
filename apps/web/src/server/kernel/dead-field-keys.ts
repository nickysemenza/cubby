import { FIELDS_SCOPE } from "@cubby/schemas/kernel/capability";
import { getTableColumns, sql, type SQL } from "drizzle-orm";

import type { Database } from "~/server/db/database";
import { textArrayParam } from "~/server/db/helpers/array-param";
import { notDeleted } from "~/server/db/helpers/predicates";
import { activeRecordKeySql } from "~/server/db/helpers/record-key";
import { repositoryQueries } from "~/server/db/repository-access.boundary";

import { markDirty } from "./dirty";
import { admitHouseholdGate, anyGateHeld } from "./gate";
import { recordOwnerKeys } from "./keys";
import type { KernelRegistry } from "./registry";
import { wakeAfterCommit } from "./wake";

/**
 * Retire the active `fields` `RecordKey`s whose record is removed (missing or
 * soft-deleted), and dirty their scopes. A `fields` scope keeps its keys on
 * every visit, so nothing else ever retires one: a removal or merge passes the
 * removed `ids` of one entity; a sweep omits them and retires at most `limit`
 * dead keys. Returns how many keys it retired.
 */
export async function retireDeadFieldKeys(
  tx: Database,
  registry: KernelRegistry,
  filter: { entity: string; ids: readonly string[] } | { limit: number },
): Promise<number> {
  if ("ids" in filter && !filter.ids.length) return 0;
  const branches = (
    registry.reconcilers.get(FIELDS_SCOPE)?.writes ?? []
  ).flatMap(({ entity, name, table }) => {
    if (!entity || ("entity" in filter && entity !== filter.entity)) return [];
    const live: SQL = getTableColumns(table).deletedAt
      ? sql`AND ${notDeleted("t")}`
      : sql``;
    return [
      sql`(
      -- includes-deleted: a key is dead when no live row of its record remains.
      SELECT rk."scopeKind", rk."scopeKey", rk.entity, rk."naturalKey"
      FROM "RecordKey" rk
      WHERE rk."scopeKind" = ${FIELDS_SCOPE} AND rk.entity = ${entity}
        AND ${activeRecordKeySql("rk")}
        ${"ids" in filter ? sql`AND rk."entityId"::text = ANY(${textArrayParam(filter.ids)})` : sql``}
        AND NOT EXISTS (SELECT 1 FROM ${sql.identifier(name)} t
          WHERE t.id = rk."entityId" ${live}))`,
    ];
  });
  if (!branches.length) return 0;
  const q = repositoryQueries(tx);
  // The gate before the RecordKey rows, the order a kernel apply takes them in.
  if (!anyGateHeld(q)) await admitHouseholdGate(q);
  const { rows } = await q.execute<{
    scopeKind: string;
    scopeKey: string;
    entity: string;
    entityId: string;
  }>(sql`
    UPDATE "RecordKey" k SET "rejectedAt" = now()
    FROM (SELECT * FROM (${sql.join(branches, sql` UNION ALL `)}) dead
      ${"limit" in filter ? sql`LIMIT ${filter.limit}` : sql``}) dead
    WHERE (k."scopeKind", k."scopeKey", k.entity, k."naturalKey")
      = (dead."scopeKind", dead."scopeKey", dead.entity, dead."naturalKey")
    RETURNING k."scopeKind", k."scopeKey", k.entity, k."entityId"::text AS "entityId"`);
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
    keys: recordOwnerKeys(rows),
    discovers: scopes,
    reason: "record-removed",
  });
  if (dirtied.count) await wakeAfterCommit(tx, dirtied);
  return rows.length;
}
