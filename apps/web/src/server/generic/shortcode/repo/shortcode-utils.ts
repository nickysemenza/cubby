/**
 * Shortcode minting — the write half of the public-id layer.
 *
 * A shortcode is non-null and immutable. Entity identities reserve codes,
 * including tombstones. Payload indexes and the Entity identity index reject
 * collisions while those identities exist.
 * Inserts mint a candidate directly and retry a rejected collision inside a
 * savepoint. An advisory preflight SELECT costs a round trip without closing
 * the race; only callers that need a free code before inserting use it.
 *
 * The read half — resolving a code back to a row — lives in `shortcode-resolver`.
 */

import { AsyncLocalStorage } from "node:async_hooks";

import type {
  ShortcodeFor,
  ShortcodeType,
} from "@cubby/schemas/values/shortcode";
import {
  generateShortcode,
  parseShortcodeFor,
} from "@cubby/schemas/values/shortcode";
import {
  eq,
  getTableColumns,
  getTableName,
  type InferInsertModel,
  type InferSelectModel,
  type SQL,
  sql,
} from "drizzle-orm";

import { entityIdentity } from "~/server/db/entity-identity-schema";
import type {
  RepositoryQueryInput,
  RepositoryQueryTransaction,
} from "~/server/db/repository-access.boundary";
import { repositoryQueries as unwrapDb } from "~/server/db/repository-access.boundary";
import { repositorySavepoint } from "~/server/db/repository-access.boundary";
import {
  loadPurchaseOrderIdentityGuard,
  loadShipmentIdentityGuard,
} from "~/server/entity-kernel/plugins";
import {
  insertEntityIdentities,
  insertPayloadsWithIdentities,
  isEntityShortcodeCollision,
} from "~/server/entity-kernel/repo/entity-identity-writer";
import { findPgError } from "~/server/errors/db-errors";

import {
  SHORTCODE_TABLE,
  type ShortcodeTable,
  type ShortcodeTableFor,
} from "./shortcode-tables";

export { SHORTCODE_TABLE } from "./shortcode-tables";
export type { ShortcodeTable, ShortcodeTableFor } from "./shortcode-tables";

/** How many fresh codes to try before giving up. */
const MAX_RETRIES = 10;

/**
 * Serialize savepoint-bearing shortcode writes sharing an active transaction.
 *
 * PostgreSQL savepoints form a strict LIFO stack on one connection, and Drizzle
 * names nested savepoints by `nestedIndex + 1`, so two concurrent `Promise.all`
 * calls on the same `DrizzleTransaction` emit overlapping `SAVEPOINT sp1`
 * blocks: a `23505` rollback in one destroys the other's writes or poisons it
 * with `25P02`. Pool-backed handles open independent transactions and are never
 * serialized; re-entrant calls inside the same async context bypass the lock.
 */
const transactionShortcodeLocks = new WeakMap<object, Promise<void>>();
const heldTransactionLocks = new AsyncLocalStorage<Set<object>>();

const runSerializedOnTransaction = async <R>(
  db: RepositoryQueryInput,
  fn: () => Promise<R>,
): Promise<R> => {
  const client = unwrapDb(db);
  if (!("rollback" in client)) {
    return fn();
  }
  const held = heldTransactionLocks.getStore();
  if (held?.has(client)) {
    return fn();
  }

  const previous = transactionShortcodeLocks.get(client) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = previous.then(() => current);
  transactionShortcodeLocks.set(client, tail);
  await previous;

  const nextHeld = new Set(held);
  nextHeld.add(client);
  try {
    return await heldTransactionLocks.run(nextHeld, fn);
  } finally {
    release();
    if (transactionShortcodeLocks.get(client) === tail) {
      transactionShortcodeLocks.delete(client);
    }
  }
};

export interface ShortcodeGeneratorPort {
  readonly generate: typeof generateShortcode;
}

const productionShortcodeGeneratorPort: ShortcodeGeneratorPort = {
  generate: generateShortcode,
};

export type ShortcodeRowFor<T extends ShortcodeType> = Omit<
  InferSelectModel<ShortcodeTableFor<T>>,
  "shortcode"
> & { shortcode: ShortcodeFor<T> };

/** Brands the code in place, keeping the table's column order. */
const parseShortcodeRow = <T extends ShortcodeType>(
  entity: T,
  row: InferSelectModel<ShortcodeTableFor<T>>,
): ShortcodeRowFor<T> => ({
  ...row,
  shortcode: parseShortcodeFor(entity, row.shortcode),
});

/**
 * Whether any identity — live, soft-deleted, or hard-deleted — ever held this
 * code. Reads `Entity` rather than the payload table because a hard-deleted
 * payload's code survives only there.
 */
const shortcodeTaken = async (
  db: RepositoryQueryInput,
  code: string,
): Promise<boolean> => {
  const existing = await unwrapDb(db)
    .select({ one: sql<number>`1` })
    .from(entityIdentity)
    .where(eq(entityIdentity.shortcode, code))
    .limit(1);
  return existing.length > 0;
};

/**
 * Generate a shortcode not yet held by any row of `entity`'s table.
 *
 * Advisory only — see the file header. Callers that insert should prefer
 * {@link insertWithShortcode}, which also survives losing the race.
 *
 * @throws if no free code is found after MAX_RETRIES attempts.
 */
export async function generateUniqueShortcode<T extends ShortcodeType>(
  db: RepositoryQueryInput,
  entity: T,
  generator: ShortcodeGeneratorPort = productionShortcodeGeneratorPort,
): Promise<ShortcodeFor<T>> {
  for (let i = 0; i < MAX_RETRIES; i++) {
    const code = generator.generate(entity);
    if (!(await shortcodeTaken(db, code))) {
      return code;
    }
  }
  throw new Error(
    `Failed to generate a unique ${entity} shortcode after ${MAX_RETRIES} attempts`,
  );
}

/**
 * Find a payload first; otherwise create identity and payload atomically.
 * A name/alias race rolls back our candidate identity before re-reading the
 * winner. Only shortcode collisions are retried; unrelated SQL failures retain
 * their original diagnostics.
 */
export async function findOrCreateWithShortcode<T extends ShortcodeType>(
  db: RepositoryQueryInput,
  entity: T,
  opts: {
    where: SQL | undefined;
    /** The caller owns a transaction when retaining this lock through subsequent writes. */
    lock?: true;
    /** Called only on create; must NOT set `shortcode` — this mints it. */
    values: () =>
      | Omit<InferInsertModel<ShortcodeTableFor<T>>, "shortcode">
      | Promise<Omit<InferInsertModel<ShortcodeTableFor<T>>, "shortcode">>;
  },
  generator: ShortcodeGeneratorPort = productionShortcodeGeneratorPort,
): Promise<{ row: ShortcodeRowFor<T>; created: boolean }> {
  // SAFETY: Drizzle cannot retain the correlation between generic entity T and
  // the generated table map's indexed union, while every generated member is
  // checked against ShortcodeTable at the declaration above.
  const table = SHORTCODE_TABLE[entity] as ShortcodeTable;

  const find = async () => {
    const query = unwrapDb(db)
      .select(getTableColumns(table))
      .from(table)
      .where(opts.where)
      .limit(1);
    const rows = opts.lock ? await query.for("update") : await query;
    // SAFETY: The projection is the full row of SHORTCODE_TABLE[entity].
    const [row] = rows as InferSelectModel<ShortcodeTableFor<T>>[];
    return row ? parseShortcodeRow(entity, row) : undefined;
  };
  return runSerializedOnTransaction(db, async () => {
    const existing = await find();
    if (existing) return { row: existing, created: false };
    try {
      const row = await insertWithShortcode(
        db,
        entity,
        await opts.values(),
        generator,
      );
      return { row, created: true };
    } catch (error) {
      if (findPgError(error)?.code !== "23505") throw error;
      const winner = await find();
      if (winner) return { row: winner, created: false };
      throw error;
    }
  });
}

/** Values accepted by the canonical identity-preserving insert. */
export type ShortcodeInsertValues<T extends ShortcodeType> = Omit<
  InferInsertModel<ShortcodeTableFor<T>>,
  "shortcode"
>;

/**
 * Supplies the shortcode identity only: required entity values, actor
 * snapshots and execution identity stay the caller's job, so tests prefer the
 * existing create/admission fixtures over a direct insert.
 */
export async function insertWithShortcode<T extends ShortcodeType>(
  db: RepositoryQueryInput,
  entity: T,
  values: ShortcodeInsertValues<T>,
  generator: ShortcodeGeneratorPort = productionShortcodeGeneratorPort,
): Promise<ShortcodeRowFor<T>> {
  const [created] = await insertManyWithShortcode(
    db,
    entity,
    [values],
    generator,
  );
  if (!created) throw new Error("Failed to insert record");
  return created;
}

/**
 * Multi-row {@link insertWithShortcode}: one identity insert and one payload
 * insert, returned in input order. A collision on any code retries the whole
 * set with fresh codes inside a new savepoint.
 */
export async function insertManyWithShortcode<T extends ShortcodeType>(
  db: RepositoryQueryInput,
  entity: T,
  values: readonly ShortcodeInsertValues<T>[],
  generator: ShortcodeGeneratorPort = productionShortcodeGeneratorPort,
): Promise<ShortcodeRowFor<T>[]> {
  if (!values.length) return [];
  // SAFETY: Drizzle cannot retain the correlation between generic entity T and
  // the generated table map's indexed union, while every generated member is
  // checked against ShortcodeTable at the declaration above.
  const table = SHORTCODE_TABLE[entity] as ShortcodeTable;
  const tableName = getTableName(table);

  return runSerializedOnTransaction(db, async () => {
    let lastError: unknown;
    for (let attempt = 0; attempt < MAX_RETRIES; attempt++) {
      const rows = values.map((value) => ({
        ...value,
        shortcode: generator.generate(entity),
      }));
      try {
        // Standalone writes also need a transaction: a rejected payload must
        // release its identity. Nested transactions isolate retries in savepoints.
        const created = await repositorySavepoint(db, async (tx) => {
          const shipmentGuard =
            entity === "shipment" ? await loadShipmentIdentityGuard() : null;
          const rowsToInsert = shipmentGuard
            ? rows.map((row) => ({
                ...row,
                id:
                  "id" in row && typeof row.id === "string"
                    ? row.id
                    : crypto.randomUUID(),
              }))
            : rows;
          if (shipmentGuard) {
            await shipmentGuard.prepareShipmentInsertGuard(
              tx,
              rowsToInsert.map((row) => ({
                id:
                  "id" in row && typeof row.id === "string"
                    ? row.id
                    : crypto.randomUUID(),
                trackingNumber:
                  "trackingNumber" in row &&
                  typeof row.trackingNumber === "string"
                    ? row.trackingNumber
                    : null,
                extraTrackingNumbers:
                  "extraTrackingNumbers" in row ? row.extraTrackingNumbers : [],
              })),
            );
          }
          const inserted = await insertPayloadsWithIdentities(
            tx,
            table,
            entity,
            rowsToInsert,
          );
          if (entity === "purchase" && inserted.length > 0) {
            const { deferPurchaseVendorOrderIdentity } =
              await loadPurchaseOrderIdentityGuard();
            await deferPurchaseVendorOrderIdentity(
              tx,
              inserted.map((row) => ({
                purchaseId: String(row.id),
                baseline: { kind: "insert" },
              })),
            );
          }
          if (shipmentGuard && inserted.length > 0) {
            await shipmentGuard.finalizeShipmentRowsWriteGuard(tx, {
              changedIds: inserted.map((row) => String(row.id)),
              syncTrackingKeys: true,
              validate: true,
            });
          }
          return inserted;
        });
        // SAFETY: The insert used SHORTCODE_TABLE[entity], so the selected
        // rows remain correlated with the same generic entity T.
        return (created as InferSelectModel<ShortcodeTableFor<T>>[]).map(
          (row) => parseShortcodeRow(entity, row),
        );
      } catch (error) {
        if (!isEntityShortcodeCollision(error, tableName)) throw error;
        lastError = error;
      }
    }
    throw new Error(
      `Failed to insert ${entity} after ${MAX_RETRIES} shortcode collisions`,
      { cause: lastError },
    );
  });
}

type StagedIdentity = {
  entity: ShortcodeType;
  row: {
    id: string;
    shortcode: string;
    createdAt: Date;
    deletedAt: Date | null;
  };
  reserved: boolean;
};

/** A staged row: its identity is assigned, its payload not yet inserted. */
export type StagedRowFor<T extends ShortcodeType> = ShortcodeInsertValues<T> & {
  id: string;
  shortcode: ShortcodeFor<T>;
  createdAt: Date;
  deletedAt: Date | null;
};

/**
 * One write layer's entity creates across kinds. Staging assigns each row's
 * id and code; the first payload insert reserves every pending identity in
 * one statement, re-minting any colliding code (no savepoint); each kind's
 * payload is one insert. Staged rows reference each other by id, never by
 * code. The caller owns the transaction and abandons it on any other failure.
 */
export class EntityInsertLayer {
  private readonly identities: StagedIdentity[] = [];

  constructor(
    readonly tx: RepositoryQueryTransaction,
    private readonly generator: ShortcodeGeneratorPort = productionShortcodeGeneratorPort,
  ) {}

  stage<T extends ShortcodeType>(
    entity: T,
    values: readonly ShortcodeInsertValues<T>[],
  ): StagedRowFor<T>[] {
    // SAFETY: Drizzle cannot retain the correlation between generic entity T
    // and the generated table map's indexed union (see insertManyWithShortcode).
    const table = SHORTCODE_TABLE[entity] as ShortcodeTable;
    const hasUpdatedAt = "updatedAt" in getTableColumns(table);
    return values.map((value) => {
      // SAFETY: the insert model for this entity plus its minted code.
      const base = value as ShortcodeInsertValues<T> & {
        id?: string;
        createdAt?: Date;
        updatedAt?: Date;
        deletedAt?: Date | null;
      };
      const createdAt = base.createdAt ?? new Date();
      // SAFETY: the same insert model with its identity columns filled.
      const row = {
        ...base,
        id: base.id ?? crypto.randomUUID(),
        shortcode: this.generator.generate(entity),
        createdAt,
        ...(hasUpdatedAt ? { updatedAt: base.updatedAt ?? createdAt } : {}),
        deletedAt: base.deletedAt ?? null,
      } as StagedRowFor<T>;
      this.identities.push({ entity, row, reserved: false });
      return row;
    });
  }

  /** Reserve every pending identity, then insert these staged payloads. */
  async insert<T extends ShortcodeType>(
    entity: T,
    rows: readonly StagedRowFor<T>[],
  ): Promise<ShortcodeRowFor<T>[]> {
    if (!rows.length) return [];
    await this.reserveIdentities();
    // SAFETY: Drizzle cannot retain the correlation between generic entity T
    // and the generated table map's indexed union (see insertManyWithShortcode).
    const table = SHORTCODE_TABLE[entity] as ShortcodeTable;
    // SAFETY: staged rows are this entity's insert model with identity columns.
    const values = rows as never[];
    const shipmentGuard =
      entity === "shipment" ? await loadShipmentIdentityGuard() : null;
    if (shipmentGuard) {
      await shipmentGuard.prepareShipmentInsertGuard(
        this.tx,
        rows.map((row) => {
          const rec = row as {
            id: string;
            trackingNumber?: string | null;
            extraTrackingNumbers?: unknown;
          };
          return {
            id: rec.id,
            trackingNumber: rec.trackingNumber ?? null,
            extraTrackingNumbers: rec.extraTrackingNumbers ?? [],
          };
        }),
      );
    }
    const created = await unwrapDb(this.tx)
      .insert(table)
      .values(values)
      .returning(getTableColumns(table));
    // SAFETY: the insert used SHORTCODE_TABLE[entity] and returned every column.
    const stored = created as InferSelectModel<ShortcodeTableFor<T>>[];
    if (entity === "purchase" && stored.length > 0) {
      const { deferPurchaseVendorOrderIdentity } =
        await loadPurchaseOrderIdentityGuard();
      await deferPurchaseVendorOrderIdentity(
        this.tx,
        stored.map((row) => ({
          purchaseId: String(row.id),
          baseline: { kind: "insert" },
        })),
      );
    }
    if (shipmentGuard && stored.length > 0) {
      await shipmentGuard.finalizeShipmentRowsWriteGuard(this.tx, {
        changedIds: stored.map((row) => String(row.id)),
        syncTrackingKeys: true,
        validate: true,
      });
    }
    return stored.map((row) => parseShortcodeRow(entity, row));
  }

  private async reserveIdentities() {
    let pending = this.identities.filter((identity) => !identity.reserved);
    for (let attempt = 0; pending.length; attempt++) {
      if (attempt === MAX_RETRIES)
        throw new Error(
          `Failed to reserve entity codes after ${MAX_RETRIES} shortcode collisions`,
        );
      const reserved = new Set(
        (
          await insertEntityIdentities(
            this.tx,
            pending.map(({ entity, row }) => ({
              id: row.id,
              kind: entity,
              shortcode: row.shortcode,
              createdAt: row.createdAt,
              deletedAt: row.deletedAt,
            })),
            { onConflictDoNothing: "shortcode" },
          )
        ).map((row) => row.id),
      );
      for (const identity of pending)
        if (reserved.has(identity.row.id)) identity.reserved = true;
        else identity.row.shortcode = this.generator.generate(identity.entity);
      pending = pending.filter((identity) => !identity.reserved);
    }
  }
}
