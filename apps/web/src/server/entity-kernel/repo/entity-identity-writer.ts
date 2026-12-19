import type { ShortcodeType } from "@cubby/schemas/values/shortcode";
import {
  getTableColumns,
  type InferInsertModel,
  type InferSelectModel,
  sql,
} from "drizzle-orm";
import type { PgTable } from "drizzle-orm/pg-core";

import { entityStoredDerivedDeclarations } from "~/server/db/derived-declarations";
import { uuidArrayParam } from "~/server/db/helpers/query";
import {
  repositoryQueries,
  repositoryTransaction,
  type RepositoryQueryClient,
  type RepositoryQueryInput,
  type RepositoryQueryTransaction,
} from "~/server/db/repository-access.boundary";
import {
  findPgError,
  type UnparsedDatabaseError,
} from "~/server/errors/db-errors";
import { liveAliasSql, liveColumnSql } from "~/server/lib/live-row";

/**
 * Transaction-local GUC set by every app-owned `"Entity"` write helper during
 * the C2d-1 online cutover so legacy `Entity_kind_count_*` triggers no-op
 * instead of double-counting while predecessor Workers continue relying on
 * those triggers.
 */
export const APP_ENTITY_KIND_COUNT_GUC = "cubby.app_entity_kind_count";

export type EntityPayloadValues<T extends PgTable> = InferInsertModel<T> & {
  shortcode: string;
  id?: string;
  createdAt?: Date;
  updatedAt?: Date;
  deletedAt?: Date | null;
};

export type EntityIdentityRowRef = {
  id: string;
  kind: ShortcodeType;
  shortcode: string | null;
};

export type EntityIdentityInsertRow = {
  id: string;
  kind: ShortcodeType;
  shortcode?: string | null;
  createdAt?: Date;
  deletedAt?: Date | null;
  mergedIntoId?: string | null;
};

export type InsertEntityIdentitiesOptions = {
  onConflictDoNothing?: "id" | "shortcode";
};

export type TombstoneEntityIdentitiesOptions = {
  /** Delete stored derived snapshot rows before tombstoning (default true). */
  pruneSnapshots?: boolean;
};

export type RestoreEntityIdentitiesOptions = {
  /** Also clear `mergedIntoId` when restoring merged-away donor identities. */
  clearMergedIntoId?: boolean;
};

type ExecutableClient = Pick<RepositoryQueryClient, "execute">;

export type EntityIdentityWriteClient =
  | RepositoryQueryInput
  | (ExecutableClient & {
      rollback?: () => never;
      transaction?: <R>(
        run: (tx: ExecutableClient) => Promise<R>,
      ) => Promise<R>;
    });

/**
 * Ensure `set_config(APP_ENTITY_KIND_COUNT_GUC, 'on', true)`, the `"Entity"`
 * write, and the `"EntityKindCountDelta"` append execute strictly inside one
 * transaction. Existing transactions are joined directly with zero extra
 * round trips; bare pool handles are wrapped in a transaction.
 */
async function inEntityWriteTransaction<T>(
  db: EntityIdentityWriteClient,
  run: (tx: ExecutableClient) => Promise<T>,
): Promise<T> {
  if ("execute" in db) {
    if ("rollback" in db) return run(db);
    if (typeof db.transaction === "function") {
      return db.transaction((tx) => run(tx));
    }
    throw new Error(
      "Entity identity writes require a transaction or transactional client",
    );
  }
  const client = repositoryQueries(db);
  if ("rollback" in client) return run(client);
  return repositoryTransaction(db, (tx) => run(tx));
}

/**
 * Insert `"Entity"` identity rows and append net positive `"EntityKindCountDelta"`
 * rows for actually-inserted live rows (`deletedAt IS NULL`) in a single
 * atomic SQL statement. Uses `jsonb_to_recordset` so arbitrarily large batches
 * never exceed Postgres's bind-parameter limit.
 */
export async function insertEntityIdentities(
  db: EntityIdentityWriteClient,
  rows: readonly EntityIdentityInsertRow[],
  options: InsertEntityIdentitiesOptions = {},
): Promise<EntityIdentityRowRef[]> {
  if (rows.length === 0) return [];
  const payload = rows.map((row) => ({
    id: row.id,
    kind: row.kind,
    shortcode: row.shortcode ?? null,
    createdAt: row.createdAt ? row.createdAt.toISOString() : null,
    deletedAt: row.deletedAt ? row.deletedAt.toISOString() : null,
    mergedIntoId: row.mergedIntoId ?? null,
  }));
  const conflictClause =
    options.onConflictDoNothing === "shortcode"
      ? sql`ON CONFLICT ("shortcode") DO NOTHING`
      : options.onConflictDoNothing === "id"
        ? sql`ON CONFLICT ("id") DO NOTHING`
        : sql``;

  return inEntityWriteTransaction(db, async (tx) => {
    const res = await tx.execute<EntityIdentityRowRef>(sql`
      WITH guc AS MATERIALIZED (
        SELECT set_config(${APP_ENTITY_KIND_COUNT_GUC}, 'on', true) AS enabled
      ),
      inserted AS (
        INSERT INTO "Entity" ("id", "kind", "shortcode", "createdAt", "deletedAt", "mergedIntoId")
        SELECT
          v."id",
          v."kind",
          v."shortcode",
          coalesce(v."createdAt", now()),
          v."deletedAt",
          v."mergedIntoId"
        FROM jsonb_to_recordset(${JSON.stringify(payload)}::jsonb)
          AS v(
            "id" uuid,
            "kind" text,
            "shortcode" text,
            "createdAt" timestamp,
            "deletedAt" timestamp,
            "mergedIntoId" uuid
          )
        CROSS JOIN guc
        ${conflictClause}
        RETURNING "id", "kind", "shortcode", "deletedAt"
      ),
      deltas AS (
        INSERT INTO "EntityKindCountDelta" ("kind", "delta")
        SELECT "kind", count(*)::int
        FROM inserted
        WHERE ${liveColumnSql()}
        GROUP BY "kind"
      )
      SELECT "id", "kind", "shortcode" FROM inserted
    `);
    return res.rows;
  });
}

/** The caller owns the transaction/savepoint, including collision rollback. */
export async function insertPayloadsWithIdentities<T extends PgTable>(
  tx: RepositoryQueryTransaction,
  table: T,
  kind: ShortcodeType,
  values: readonly EntityPayloadValues<T>[],
): Promise<InferSelectModel<T>[]> {
  if (values.length === 0) return [];
  const columns = getTableColumns(table);
  const hasUpdatedAt = "updatedAt" in columns;
  const rows = values.map((value) => {
    const createdAt = value.createdAt ?? new Date();
    return {
      ...value,
      id: value.id ?? crypto.randomUUID(),
      createdAt,
      ...(hasUpdatedAt ? { updatedAt: value.updatedAt ?? createdAt } : {}),
      deletedAt: value.deletedAt ?? null,
    };
  });
  await insertEntityIdentities(
    tx,
    rows.map((row) => ({
      id: row.id,
      kind,
      shortcode: row.shortcode,
      createdAt: row.createdAt,
      deletedAt: row.deletedAt,
    })),
  );
  const created = await tx.insert(table).values(rows).returning(columns);
  // SAFETY: The returning projection contains every column of this same T.
  return created as InferSelectModel<T>[];
}

export async function insertPayloadWithIdentity<T extends PgTable>(
  tx: RepositoryQueryTransaction,
  table: T,
  kind: ShortcodeType,
  values: EntityPayloadValues<T>,
): Promise<InferSelectModel<T>> {
  const [created] = await insertPayloadsWithIdentities(tx, table, kind, [
    values,
  ]);
  if (!created) throw new Error("Failed to insert record");
  return created;
}

/** Only shortcode collisions justify minting another code. */
export function isEntityShortcodeCollision(
  error: UnparsedDatabaseError,
  tableName: string,
): boolean {
  const pg = findPgError(error);
  if (pg?.code !== "23505") return false;
  return [`${tableName}_shortcode_unique`, "Entity_shortcode_unique"].some(
    (indexName) =>
      pg.constraint === indexName || (pg.message?.includes(indexName) ?? false),
  );
}

/**
 * Keep the first tombstone and every redirect; identities and codes survive.
 * Filters `WHERE "deletedAt" IS NULL` and appends `-count` deltas per kind
 * strictly for rows actually transitioned from live to tombstoned.
 */
export async function tombstoneEntityIdentities(
  db: EntityIdentityWriteClient,
  ids: readonly string[],
  at = new Date(),
  options: TombstoneEntityIdentitiesOptions = {},
): Promise<EntityIdentityRowRef[]> {
  if (ids.length === 0) return [];
  const pruneSnapshots = options.pruneSnapshots ?? true;
  return inEntityWriteTransaction(db, async (tx) => {
    if (pruneSnapshots) {
      // Publication locks its Job before projection rows; removal uses that order too.
      // A tombstone has no derived values; the drain never republishes one.
      const snapshots = new Set(
        entityStoredDerivedDeclarations().flatMap((entry) =>
          entry.snapshotSource && !entry.snapshotSource.view
            ? [entry.snapshotSource.table]
            : [],
        ),
      );
      for (const table of snapshots)
        await tx.execute(
          sql`DELETE FROM ${sql.identifier(table)} WHERE "entityId" = ANY(${uuidArrayParam(ids)})`,
        );
    }
    const res = await tx.execute<EntityIdentityRowRef>(sql`
      WITH guc AS MATERIALIZED (
        SELECT set_config(${APP_ENTITY_KIND_COUNT_GUC}, 'on', true) AS enabled
      ),
      tombstoned AS (
        UPDATE "Entity" e
        SET "deletedAt" = ${at.toISOString()}::timestamp
        FROM guc
        WHERE e."id" = ANY(${uuidArrayParam(ids)})
          AND ${liveAliasSql("e")}
        RETURNING e."id", e."kind", e."shortcode"
      ),
      deltas AS (
        INSERT INTO "EntityKindCountDelta" ("kind", "delta")
        SELECT "kind", -count(*)::int
        FROM tombstoned
        GROUP BY "kind"
      )
      SELECT "id", "kind", "shortcode" FROM tombstoned
    `);
    return res.rows;
  });
}

/**
 * Restore tombstoned `"Entity"` identities (`deletedAt` non-null -> null) and
 * optionally clear `mergedIntoId`. Appends `+count` deltas per kind strictly
 * for rows that actually transitioned from tombstoned to live.
 */
export async function restoreEntityIdentities(
  db: EntityIdentityWriteClient,
  ids: readonly string[],
  options: RestoreEntityIdentitiesOptions = {},
): Promise<EntityIdentityRowRef[]> {
  if (ids.length === 0) return [];
  const clearMergedClause = options.clearMergedIntoId
    ? sql`, "mergedIntoId" = NULL`
    : sql``;
  return inEntityWriteTransaction(db, async (tx) => {
    const res = await tx.execute<EntityIdentityRowRef>(sql`
      WITH guc AS MATERIALIZED (
        SELECT set_config(${APP_ENTITY_KIND_COUNT_GUC}, 'on', true) AS enabled
      ),
      restored AS (
        UPDATE "Entity" e
        SET "deletedAt" = NULL${clearMergedClause}
        FROM guc
        WHERE e."id" = ANY(${uuidArrayParam(ids)})
          AND e."deletedAt" IS NOT NULL
        RETURNING e."id", e."kind", e."shortcode"
      ),
      deltas AS (
        INSERT INTO "EntityKindCountDelta" ("kind", "delta")
        SELECT "kind", count(*)::int
        FROM restored
        GROUP BY "kind"
      )
      SELECT "id", "kind", "shortcode" FROM restored
    `);
    return res.rows;
  });
}

/**
 * Point each loser identity at `keepId` and path-compress any older redirect
 * that targeted a loser so every redirect stays one hop. Captures pre-update
 * liveness under `FOR NO KEY UPDATE OF e` in `id` order inside the same
 * statement so `-1` deltas are emitted ONLY for rows that transitioned from
 * live to deleted (never over-decrementing already-deleted transitive
 * redirects) while preserving predecessor `NO KEY UPDATE` FK `KEY SHARE`
 * compatibility.
 */
export async function redirectAndTombstoneEntityIdentities(
  db: EntityIdentityWriteClient,
  keepId: string,
  loserIds: readonly string[],
  at?: Date,
): Promise<EntityIdentityRowRef[]> {
  if (loserIds.length === 0) return [];
  const deletedAtExpr = at ? sql`${at.toISOString()}::timestamp` : sql`now()`;
  return inEntityWriteTransaction(db, async (tx) => {
    const res = await tx.execute<EntityIdentityRowRef>(sql`
      WITH guc AS MATERIALIZED (
        SELECT set_config(${APP_ENTITY_KIND_COUNT_GUC}, 'on', true) AS enabled
      ),
      before AS (
        SELECT e."id", e."kind", (${liveAliasSql("e")}) AS was_live
        FROM "Entity" e
        CROSS JOIN guc
        WHERE e."id" = ANY(${uuidArrayParam(loserIds)})
           OR e."mergedIntoId" = ANY(${uuidArrayParam(loserIds)})
        ORDER BY e."id"
        FOR NO KEY UPDATE OF e
      ),
      updated AS (
        UPDATE "Entity" e
        SET
          "mergedIntoId" = ${keepId}::uuid,
          "deletedAt" = coalesce(e."deletedAt", ${deletedAtExpr})
        FROM before b
        WHERE e."id" = b."id"
        RETURNING e."id", e."kind", e."shortcode", b.was_live
      ),
      deltas AS (
        INSERT INTO "EntityKindCountDelta" ("kind", "delta")
        SELECT "kind", -count(*)::int
        FROM updated
        WHERE was_live
        GROUP BY "kind"
      )
      SELECT "id", "kind", "shortcode" FROM updated
    `);
    return res.rows;
  });
}

/**
 * Repoint already-tombstoned merge redirects to a new target without changing
 * `deletedAt` (zero live-count delta). PostgreSQL's `Entity_merged_is_deleted_check`
 * enforces that every repointed row remains tombstoned.
 */
export async function repointEntityMergeRedirects(
  db: EntityIdentityWriteClient,
  ids: readonly string[],
  mergedIntoId: string,
): Promise<EntityIdentityRowRef[]> {
  if (ids.length === 0) return [];
  return inEntityWriteTransaction(db, async (tx) => {
    const res = await tx.execute<EntityIdentityRowRef>(sql`
      WITH guc AS MATERIALIZED (
        SELECT set_config(${APP_ENTITY_KIND_COUNT_GUC}, 'on', true) AS enabled
      )
      UPDATE "Entity" e
      SET "mergedIntoId" = ${mergedIntoId}::uuid
      FROM guc
      WHERE e."id" = ANY(${uuidArrayParam(ids)})
      RETURNING e."id", e."kind", e."shortcode"
    `);
    return res.rows;
  });
}
