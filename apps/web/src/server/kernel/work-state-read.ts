/**
 * Read questions over kernel work state, asked with the declared states in
 * `work-state.ts`: backlog per scope kind and Ask feature (with the oldest
 * claimable item of each), scope history, and how many scopes depend on
 * indexed keys.
 */
import { kernelStage } from "@cubby/schemas/kernel/stage";
import { and, inArray, isNull, sql } from "drizzle-orm";

import type { Database } from "~/server/db/database";
import { entityIdentity } from "~/server/db/entity-identity-schema";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { sqlEnumConstant } from "~/server/db/sql-enum";

import type { ColumnValues, Key, ReadIndex } from "./define";
import { scopesReadingSql } from "./dirty";
import { indexKey } from "./keys";
import type { KernelRegistry } from "./registry";
import { isoText } from "./sql-time";
import { askWork, scopeWork } from "./work-state";

export type ScopeBacklog = {
  kind: string;
  immediateReady: number;
  routineReady: number;
  claimed: number;
  waiting: number;
  oldestReadyAt: string | null;
  stuck: number;
};

export type AskBacklog = {
  feature: string;
  immediateQueued: number;
  routineQueued: number;
  claimed: number;
  external: number;
  oldestQueuedAt: string | null;
};

/** Backlog per scope kind and per Ask feature, with the oldest claimable item of each. */
export async function readWorkBacklog(db: Database): Promise<{
  scopes: ScopeBacklog[];
  asks: AskBacklog[];
}> {
  const q = repositoryQueries(db);
  const d = sql`d`;
  const a = sql`a`;
  const [scopes, asks] = await Promise.all([
    q.execute<ScopeBacklog>(sql`
      SELECT coalesce(dirty.kind, stuck.kind) AS kind,
        coalesce(dirty."immediateReady", 0) AS "immediateReady",
        coalesce(dirty."routineReady", 0) AS "routineReady",
        coalesce(dirty.claimed, 0) AS claimed,
        coalesce(dirty.waiting, 0) AS waiting,
        dirty."oldestReadyAt", coalesce(stuck.n, 0) AS stuck
      FROM (
        SELECT d."scopeKind" AS kind,
          count(*) FILTER (WHERE ${scopeWork.immediate.sql(d)})::int AS "immediateReady",
          count(*) FILTER (WHERE ${scopeWork.routine.sql(d)})::int AS "routineReady",
          count(*) FILTER (WHERE ${scopeWork.leased.sql(d)})::int AS claimed,
          count(*) FILTER (WHERE ${scopeWork.waiting.sql(d)})::int AS waiting,
          ${isoText(sql`min(d."availableAt") FILTER (WHERE ${scopeWork.claimable.sql(d)})`)} AS "oldestReadyAt"
        FROM "ScopeDirty" d GROUP BY d."scopeKind"
      ) dirty
      FULL JOIN (
        SELECT "scopeKind" AS kind, count(*)::int AS n FROM "ScopeState"
        WHERE stage = ${sqlEnumConstant(kernelStage, "stuck")} GROUP BY "scopeKind"
      ) stuck USING (kind)`),
    q.execute<AskBacklog>(sql`
      SELECT a.feature,
        count(*) FILTER (WHERE ${askWork.immediate.sql(a)})::int AS "immediateQueued",
        count(*) FILTER (WHERE ${askWork.routine.sql(a)})::int AS "routineQueued",
        count(*) FILTER (WHERE ${askWork.leased.sql(a)})::int AS claimed,
        count(*) FILTER (WHERE ${askWork.external.sql(a)})::int AS external,
        ${isoText(sql`min(a."availableAt") FILTER (WHERE ${askWork.ready.sql(a)})`)} AS "oldestQueuedAt"
      FROM "Ask" a
      WHERE ${askWork.open.sql(a)}
      GROUP BY a.feature`),
  ]);
  return { scopes: scopes.rows, asks: asks.rows };
}

/**
 * Scope history: whether the scope's last reconciliation read `inputHash`
 * and nothing dirtied the scope since, so that reading is still current.
 */
export async function scopeReadInputCurrently(
  db: Database,
  scope: { kind: string; key: string },
  inputHash: string,
): Promise<boolean> {
  const result = await repositoryQueries(db).execute<{ current: boolean }>(
    sql`SELECT EXISTS (
      SELECT 1 FROM "ScopeState" s, jsonb_array_elements(s.inputs) used
      WHERE s."scopeKind" = ${scope.kind} AND s."scopeKey" = ${scope.key}
        AND used->>'inputHash' = ${inputHash}
        AND NOT EXISTS (SELECT 1 FROM "ScopeDirty" changed
          WHERE changed."scopeKind" = s."scopeKind" AND changed."scopeKey" = s."scopeKey")) AS current`,
  );
  return result.rows[0]?.current ?? false;
}

/**
 * How many scopes read each indexed key, per record holding it: each record
 * of the `indexes` tables, with the scopes its memberships reach resolved
 * from current rows, largest dependents first.
 */
export async function dependentScopeCounts(
  db: Database,
  registry: KernelRegistry,
  input: { indexes: readonly ReadIndex[]; limit: number },
): Promise<{ shortcode: string; label: string; affectedCount: number }[]> {
  const q = repositoryQueries(db);
  const entries: { shortcode: string; label: string; keys: Key[] }[] = [];
  for (const index of input.indexes) {
    const rows: ColumnValues[] = await q.select().from(index.table);
    const ids = rows.map((row) => String(row.id));
    if (!ids.length) continue;
    const entities = await q
      .select({ id: entityIdentity.id, shortcode: entityIdentity.shortcode })
      .from(entityIdentity)
      .where(
        and(inArray(entityIdentity.id, ids), isNull(entityIdentity.deletedAt)),
      );
    const shortcodes = new Map(
      entities.flatMap(({ id, shortcode }) =>
        shortcode ? [[id, shortcode] as const] : [],
      ),
    );
    for (const row of rows) {
      const shortcode = shortcodes.get(String(row.id));
      const keys = index
        .values(row)
        .map((value) => indexKey(index.name, value));
      if (shortcode && keys.length)
        entries.push({ shortcode, label: index.name, keys });
    }
  }
  const counts: { shortcode: string; label: string; affectedCount: number }[] =
    [];
  for (let start = 0; start < entries.length; start += COUNT_PAGE) {
    const page = entries.slice(start, start + COUNT_PAGE);
    const { rows } = await q.execute<{ entry: number; affectedCount: number }>(
      sql`SELECT entry, count(DISTINCT (kind, key))::int AS "affectedCount" FROM (${sql.join(
        page.map(
          (entry, offset) =>
            sql`SELECT ${offset}::int AS entry, reader.kind, reader.key FROM (${scopesReadingSql(registry, entry.keys)}) reader`,
        ),
        sql` UNION ALL `,
      )}) readers WHERE key IS NOT NULL GROUP BY entry`,
    );
    for (const { entry, affectedCount } of rows) {
      const { shortcode, label } = page[entry]!;
      counts.push({ shortcode, label, affectedCount });
    }
  }
  return counts
    .sort(
      (a, b) =>
        b.affectedCount - a.affectedCount ||
        (a.shortcode < b.shortcode ? -1 : a.shortcode > b.shortcode ? 1 : 0) ||
        (a.label < b.label ? -1 : a.label > b.label ? 1 : 0),
    )
    .slice(0, input.limit);
}

/** Records one dependent-count statement resolves. */
const COUNT_PAGE = 50;
