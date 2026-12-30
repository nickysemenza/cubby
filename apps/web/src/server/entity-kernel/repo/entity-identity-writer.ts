import {
  // oxlint-disable-next-line no-restricted-imports -- The one place that draws codes.
  generateShortcode,
  type ShortcodeType,
} from "@cubby/schemas/values/shortcode";
import {
  getTableColumns,
  type InferInsertModel,
  type InferSelectModel,
  sql,
} from "drizzle-orm";
import type { PgTable } from "drizzle-orm/pg-core";
import { partition } from "es-toolkit";

import { entityStoredDerivedDeclarations } from "~/server/db/derived-declarations";
import { uuidArrayParam } from "~/server/db/helpers/query";
import {
  repositoryQueries,
  repositoryTransaction,
  type RepositoryQueryClient,
  type RepositoryQueryInput,
  type RepositoryQueryTransaction,
} from "~/server/db/repository-access.boundary";
import { createAppError } from "~/server/errors/app-error";
import { liveAliasSql, liveColumnSql } from "~/server/lib/live-row";

export interface ShortcodeGeneratorPort {
  readonly generate: typeof generateShortcode;
}

/** Draws every new code. Tests spy on it to force a collision. */
export const shortcodeGenerator: ShortcodeGeneratorPort = {
  generate: generateShortcode,
};

/** Grouped live row count per entity kind, combining base snapshots with appended deltas. */
export const entityKindLiveCountsSql = sql`
  SELECT kind, GREATEST(0, sum(n))::int AS n
  FROM (
    SELECT kind, "liveCount" AS n FROM "EntityKindCount"
    UNION ALL
    SELECT kind, delta AS n FROM "EntityKindCountDelta"
  ) counts
  GROUP BY kind`;

/** How often one write may draw codes before it gives up. */
const MAX_DRAWS = 10;

/** Without a `shortcode` the writer draws a free one; a given one is kept, and
 * fails the insert when it is taken. */
export type EntityPayloadValues<T extends PgTable> = Omit<
  InferInsertModel<T>,
  "shortcode"
> & {
  shortcode?: string;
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
 * Ensure the `"Entity"` write and its `"EntityKindCountDelta"` append execute
 * strictly inside one transaction. Existing transactions are joined directly
 * with zero extra round trips; bare pool handles are wrapped in a transaction.
 */
async function inEntityWriteTransaction<T>(
  db: EntityIdentityWriteClient,
  run: (tx: ExecutableClient) => Promise<T>,
): Promise<T> {
  if ("execute" in db) {
    if ("rollback" in db) return run(db);
    if (typeof db.transaction === "function") {
      return db.transaction(run);
    }
    throw new Error(
      "Entity identity writes require a transaction or transactional client",
    );
  }
  const client = repositoryQueries(db);
  if ("rollback" in client) return run(client);
  return repositoryTransaction(db, run);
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
      WITH inserted AS (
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

/** A row whose code was drawn at random, before its identity is reserved. */
export type DrawnIdentity = {
  kind: ShortcodeType;
  row: {
    id: string;
    shortcode: string;
    createdAt: Date;
    deletedAt: Date | null;
  };
};

/**
 * Reserve identities whose codes were drawn at random. A code that is taken,
 * also by a tombstone, by another row here or by a transaction this waited
 * for, is skipped instead of rejected, so the transaction stays usable without
 * a savepoint. Those rows get another code, written onto `row`. Costs no
 * extra round trip unless a code is taken, then one for all that were.
 */
export async function reserveDrawnIdentities(
  tx: RepositoryQueryTransaction,
  identities: readonly DrawnIdentity[],
  generator: ShortcodeGeneratorPort,
): Promise<void> {
  let pending = identities;
  for (let draw = 1; pending.length; draw++) {
    const reserved = new Set(
      (
        await insertEntityIdentities(
          tx,
          pending.map(({ kind, row }) => ({
            id: row.id,
            kind,
            shortcode: row.shortcode,
            createdAt: row.createdAt,
            deletedAt: row.deletedAt,
          })),
          { onConflictDoNothing: "shortcode" },
        )
      ).map(({ id }) => id),
    );
    pending = pending.filter(({ row }) => !reserved.has(row.id));
    if (pending.length && draw === MAX_DRAWS)
      throw createAppError(
        "DATABASE_WRITE_BUSY",
        "Cubby could not find a free code for a new record. Retry the unchanged operation with the same operation ID.",
      );
    for (const { kind, row } of pending)
      row.shortcode = generator.generate(kind);
  }
}

/** The caller owns the transaction. Read each row's code from the result. */
export async function insertPayloadsWithIdentities<T extends PgTable>(
  tx: RepositoryQueryTransaction,
  table: T,
  kind: ShortcodeType,
  values: readonly EntityPayloadValues<T>[],
  generator: ShortcodeGeneratorPort = shortcodeGenerator,
): Promise<InferSelectModel<T>[]> {
  if (values.length === 0) return [];
  const columns = getTableColumns(table);
  const hasUpdatedAt = "updatedAt" in columns;
  const rows = values.map((value) => {
    const createdAt = value.createdAt ?? new Date();
    return {
      ...value,
      id: value.id ?? crypto.randomUUID(),
      shortcode: value.shortcode ?? generator.generate(kind),
      createdAt,
      ...(hasUpdatedAt ? { updatedAt: value.updatedAt ?? createdAt } : {}),
      deletedAt: value.deletedAt ?? null,
    };
  });
  const [given, drawn] = partition(rows, (_, i) => values[i]!.shortcode);
  await insertEntityIdentities(
    tx,
    given.map(({ id, shortcode, createdAt, deletedAt }) => ({
      id,
      kind,
      shortcode,
      createdAt,
      deletedAt,
    })),
  );
  await reserveDrawnIdentities(
    tx,
    drawn.map((row) => ({ kind, row })),
    generator,
  );
  // SAFETY: these rows are T's insert model with the identity columns filled.
  const payload = rows as never[];
  const created = await tx.insert(table).values(payload).returning(columns);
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
      WITH tombstoned AS (
        UPDATE "Entity" e
        SET "deletedAt" = ${at.toISOString()}::timestamp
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
      WITH restored AS (
        UPDATE "Entity" e
        SET "deletedAt" = NULL${clearMergedClause}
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
      WITH before AS (
        SELECT e."id", e."kind", (${liveAliasSql("e")}) AS was_live
        FROM "Entity" e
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
      UPDATE "Entity" e
      SET "mergedIntoId" = ${mergedIntoId}::uuid
      WHERE e."id" = ANY(${uuidArrayParam(ids)})
      RETURNING e."id", e."kind", e."shortcode"
    `);
    return res.rows;
  });
}
