/**
 * Read questions over kernel work state, asked with the declared states in
 * `work-state.ts`: backlog per scope kind and Ask feature (with the oldest
 * claimable item of each), scope history, and how many scopes depend on
 * indexed keys.
 */
import { kernelStage } from "@cubby/schemas/kernel/stage";
import { sql } from "drizzle-orm";

import type { Database } from "~/server/db/database";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { sqlEnumConstant } from "~/server/db/sql-enum";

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
