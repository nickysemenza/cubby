import type { GalleryEntity } from "@cubby/schemas/entity-manifest";
/**
 * Database CRUD helper functions.
 * Insert, update, and batch operations with proper error handling.
 */
import type { ImageId } from "@cubby/schemas/identifiers";
import type {
  AnyColumn,
  GetColumnData,
  InferInsertModel,
  InferSelectModel,
} from "drizzle-orm";
import {
  and,
  Column,
  is,
  eq,
  getTableColumns,
  getTableName,
  inArray,
  sql,
  SQL,
} from "drizzle-orm";
import {
  PgDialect,
  type PgTable,
  type PgInsertValue,
  type PgUpdateSetSource,
} from "drizzle-orm/pg-core";
import { type JSONType, z } from "zod";

import type { Database } from "~/server/db/database";
import { notDeleted } from "~/server/db/helpers/predicates";
import {
  repositoryQueries as unwrapDb,
  repositoryTransactionOn as withTransactionOn,
  type RepositoryQueryClient,
  type RepositoryQueryTransaction,
} from "~/server/db/repository-access.boundary";
import { entityAttachment, image } from "~/server/db/retained-tables";
import { createAppError } from "~/server/errors/app-error";
import { TraceNames, withTrace } from "~/server/observability/tracing";

import { columnArrayParam } from "./query";

/**
 * Insert a single record and return it.
 * Cleaner than manually destructuring the returning() array.
 * Accepts both Database and RepositoryQueryTransaction.
 */
export const insertAndReturn = async <T extends PgTable>(
  db: Database | RepositoryQueryTransaction,
  table: T,
  values: PgInsertValue<T>,
): Promise<InferSelectModel<T>> => {
  return withTrace(TraceNames.db("insert"), async (span) => {
    span.setAttribute("db.table", getTableName(table));
    const client = unwrapDb(db);
    const result = await client
      .insert(table)
      .values(values)
      .returning(getTableColumns(table));
    // SAFETY: Both Pg drivers return an explicit returning projection as rows;
    // the query-result HKT union cannot retain the shared array container.
    const [created] = result as InferSelectModel<T>[];
    if (!created) {
      throw new Error("Failed to insert record");
    }
    return created;
  });
};

/**
 * Update a single record and return it.
 * Cleaner than manually destructuring the returning() array.
 * Accepts both Database and RepositoryQueryTransaction.
 */
export const updateAndReturn = async <T extends PgTable>(
  db: Database | RepositoryQueryTransaction,
  table: T,
  values: PgUpdateSetSource<T>,
  where: SQL | undefined,
): Promise<InferSelectModel<T>> => {
  return withTrace(TraceNames.db("update"), async (span) => {
    span.setAttribute("db.table", getTableName(table));
    const client = unwrapDb(db);
    // If no values to update, just fetch and return the existing record
    // This handles cases like image-only updates where the main table doesn't change
    if (Object.keys(values).length === 0) {
      span.setAttribute("db.noop", true);
      const result = await client
        .select(getTableColumns(table))
        .from(table)
        .where(where);
      // SAFETY: Both Pg drivers execute this explicit full projection as rows;
      // the query-result HKT union cannot retain the shared array container.
      const [existing] = result as InferSelectModel<T>[];
      if (!existing) {
        throw new Error("Failed to update record");
      }
      return existing;
    }

    const result = await client
      .update(table)
      .set(values)
      .where(where)
      .returning(getTableColumns(table));
    // SAFETY: Both Pg drivers return the explicit columns from this same T as
    // rows; only the query-result HKT union obscures their common container.
    const [updated] = result as InferSelectModel<T>[];
    if (!updated) {
      throw new Error("Failed to update record");
    }
    return updated;
  });
};

/**
 * Update distinct rows by one unique key, preserving input order and native
 * column encoding/return decoding. Undefined/empty patches do not write; null
 * writes SQL NULL. Callers supply SQL explicitly when they need JSON null.
 * Returning columns are explicit, starting with the key used for correlation.
 * The key is immutable here. Transactions and domain events belong to callers.
 */
export async function updateManyAndReturn<
  T extends PgTable,
  K extends keyof T["_"]["columns"] & keyof InferSelectModel<T> & string,
  const R extends keyof T["_"]["columns"] & keyof InferSelectModel<T> & string =
    never,
>(
  db: Database | RepositoryQueryTransaction,
  table: T,
  input: {
    key: K;
    returning: readonly [NoInfer<K>, ...R[]];
    changes: readonly {
      keyValue: InferSelectModel<T>[K];
      patch: PgUpdateSetSource<T>;
    }[];
  },
): Promise<Pick<InferSelectModel<T>, K | R>[]> {
  const columns = getTableColumns(table);
  const keyColumn = columns[input.key];
  if (!keyColumn) throw new Error("Unknown bulk update key");
  const returning = Object.fromEntries(
    input.returning.map((key) => {
      const column = columns[key];
      if (!column) throw new Error("Unknown bulk returning column");
      return [key, column];
    }),
  );
  const keyIdentity = (value: InferSelectModel<T>[K]) => {
    const encoded: unknown = keyColumn.mapToDriverValue(value);
    if (typeof encoded === "string")
      return keyColumn.getSQLType() === "uuid"
        ? z.guid().parse(encoded).toLowerCase()
        : encoded;
    if (typeof encoded === "number" || typeof encoded === "bigint")
      return encoded;
    throw new Error("Bulk updates require scalar unique keys");
  };
  const dialect = new PgDialect();
  const columnCount = Object.keys(columns).length;
  const parameterLimit = 30000;
  const seen = new Set<string | number | bigint>();
  const groups = new Map<
    string,
    {
      keyValue: InferSelectModel<T>[K];
      values: [string, unknown][];
      parameters: number;
      bytes: number;
    }[]
  >();
  for (const { keyValue, patch } of input.changes) {
    const identity = keyIdentity(keyValue);
    if (seen.has(identity)) throw new Error("Duplicate bulk update key");
    seen.add(identity);
    const values = Object.entries(patch)
      .filter(([, value]) => value !== undefined)
      .sort(([a], [b]) => a.localeCompare(b));
    if (!values.length) continue;
    if (values.some(([key]) => key === input.key || !columns[key]))
      throw new Error("Bulk updates require known non-key columns");
    // Compile each value expression, including nested SQL parameters, before
    // any writes. The extra key per column and WHERE key conservatively cover
    // CASE admission; omitted native update hooks have column-count headroom.
    let parameters = 1;
    let bytes = 0;
    for (const [key, value] of values) {
      const column = columns[key];
      if (!column) throw new Error("Unknown bulk update column");
      const encoded =
        is(value, SQL) || is(value, Column) ? value : sql.param(value, column);
      const compiled = dialect.sqlToQuery(sql`${encoded}`);
      parameters += 1 + compiled.params.length;
      bytes += compiled.sql.length * 3;
      for (const parameter of compiled.params)
        bytes += typeof parameter === "string" ? parameter.length * 3 : 32;
    }
    if (parameters + columnCount > parameterLimit)
      throw new Error("Individual bulk update exceeds parameter budget");
    const columnSet = JSON.stringify(values.map(([key]) => key));
    const group = groups.get(columnSet) ?? [];
    group.push({ keyValue, values, parameters, bytes });
    groups.set(columnSet, group);
  }
  const byKey = new Map<
    string | number | bigint,
    Pick<InferSelectModel<T>, K | R>
  >();
  for (const group of groups.values()) {
    const first = group[0]!;
    for (let offset = 0; offset < group.length;) {
      let end = offset;
      let parameters = columnCount;
      let bytes = 0;
      while (end < group.length && end - offset < 128) {
        const entry = group[end]!;
        if (
          end > offset &&
          (parameters + entry.parameters > parameterLimit ||
            bytes + entry.bytes > 2_000_000)
        )
          break;
        parameters += entry.parameters;
        bytes += entry.bytes;
        end += 1;
      }
      const batch = group.slice(offset, end);
      offset = end;
      const values = Object.fromEntries(
        first.values.map(([key], index) => {
          const column = columns[key];
          if (!column) throw new Error("Unknown bulk update column");
          const firstValue = batch[0]?.values[index]?.[1];
          if (batch.every((entry) => entry.values[index]?.[1] === firstValue)) {
            const encoded =
              is(firstValue, SQL) || is(firstValue, Column)
                ? firstValue
                : sql.param(firstValue, column);
            return [key, sql`${encoded}`];
          }
          const branches = batch.map((entry) => {
            const value = entry.values[index]?.[1];
            const encoded =
              is(value, SQL) || is(value, Column)
                ? value
                : sql.param(value, column);
            return sql`WHEN ${sql.param(entry.keyValue, keyColumn)} THEN ${encoded}`;
          });
          // ELSE supplies the actual column type even for an all-null CASE.
          return [
            key,
            sql`CASE ${keyColumn} ${sql.join(branches, sql` `)} ELSE ${column} END`,
          ];
        }),
      );
      // SAFETY: keys were checked against this table and every write is SQL;
      // Drizzle's generic mapped set type cannot retain that relationship.
      const result = await unwrapDb(db)
        .update(table)
        .set(values as PgUpdateSetSource<T>)
        .where(
          inArray(
            keyColumn,
            batch.map((entry) => entry.keyValue),
          ),
        )
        .returning(returning);
      // SAFETY: the projection selects only the requested native columns of T,
      // including K; the query-result HKT loses the selected keys and container.
      for (const row of result as Pick<InferSelectModel<T>, K | R>[])
        byKey.set(keyIdentity(row[input.key]), row);
    }
  }
  return input.changes.flatMap(({ keyValue }) => {
    const row = byKey.get(keyIdentity(keyValue));
    return row ? [row] : [];
  });
}

export const updateLiveAndReturn = async <
  T extends PgTable & { id: AnyColumn; deletedAt: AnyColumn },
>(
  db: Database | RepositoryQueryTransaction,
  table: T,
  values: PgUpdateSetSource<T>,
  id: string,
): Promise<InferSelectModel<T>> => {
  return withTransactionOn(db, (tx) =>
    updateAndReturn(
      tx,
      table,
      values,
      and(eq(table.id, id), notDeleted(table)),
    ),
  );
};

/**
 * Bump `updatedAt` on the live rows of `table` among `ids`: a write to a
 * related row (an attachment, an expense, an allocation) changes what the
 * parent shows, so the parent reads as updated too.
 */
export const touchUpdatedAt = async <
  T extends PgTable & {
    id: AnyColumn;
    deletedAt: AnyColumn;
    updatedAt: AnyColumn;
  },
>(
  db: Database | RepositoryQueryTransaction,
  table: T,
  ids: readonly string[],
  at = new Date(),
): Promise<void> => {
  const unique = [...new Set(ids)];
  if (unique.length === 0) return;
  // SAFETY: the constraint guarantees an `updatedAt` column; Drizzle's mapped
  // set type cannot see that through the generic table parameter.
  const values = { updatedAt: at } as PgUpdateSetSource<T>;
  await unwrapDb(db)
    .update(table)
    .set(values)
    .where(and(inArray(table.id, unique), notDeleted(table)));
};

/**
 * Associates already-uploaded images with an entity by creating join table
 * records. It never changes an Image's status: a client-staged PENDING upload
 * becomes UPLOADED only through verified promotion — its bytes inspected and
 * bound to a server-owned key (`bindStagedImageUpload` +
 * `adoptBoundImageUpload`, which the entity kernel runs for every
 * `pendingImageIds` write) or the attachment pipeline's own
 * `persistVerifiedUpload`. A PENDING row reaching this helper is refused,
 * except under `pendingActivatedByCaller`, for a caller that holds the row
 * locks and activates the verified rows itself before its transaction commits
 * (the photo-import commit).
 *
 * `imageIds` must already be raw `Image.id` uuids — NOT public `IMG-`
 * shortcodes. The create/update `pendingImageIds` flows receive public
 * shortcodes over the wire and must resolve them via
 * `resolveAllPresent(tx, "image", …)` BEFORE calling this; the internal
 * attach paths (`associateImageWithEntity`, `associateImagesWithProduct`/
 * `associateImagesWithRecipe`) pass a row's own `Image.id` straight from an
 * insert and were never shortcodes, so resolving inside this function would
 * silently no-op every one of them.
 *
 * `imageIds` is typed `ImageId[]`, not `string[]`, for the same reason
 * `applyImageOrder`/`detachImagesFromEntity` are: it turns a caller that
 * forgets to resolve a public shortcode first into a compile error instead of
 * a runtime `invalid input syntax for type uuid`.
 */
export type ImageJoinTable = PgTable & {
  id: AnyColumn;
  updatedAt: AnyColumn;
  imageId: AnyColumn;
  sortOrder: AnyColumn;
  deletedAt: AnyColumn;
};

export interface ImageJoinBinding<
  TTable extends ImageJoinTable,
  TParentColumn extends AnyColumn,
> {
  table: TTable;
  parentIdColumn: TParentColumn;
  insertRow: (
    parentId: GetColumnData<TParentColumn>,
    imageId: ImageId,
    sortOrder: number,
  ) => PgInsertValue<TTable>;
  sortOrderUpdate: (sortOrder: number) => PgUpdateSetSource<TTable>;
}

/**
 * The gallery binding of an entity whose declaration says `images: "gallery"`.
 * Every binding targets the shared `EntityAttachment` table (ADR 0006); a null
 * Purchase document kind reads as `other`; Product galleries store `item`.
 */
export const galleryBinding = (
  entityKind: GalleryEntity,
): ImageJoinBinding<
  typeof entityAttachment,
  typeof entityAttachment.entityId
> => ({
  table: entityAttachment,
  parentIdColumn: entityAttachment.entityId,
  insertRow: (entityId, imageId, sortOrder) =>
    ({
      entityId,
      entityKind,
      imageId,
      sortOrder,
      role: "attachment",
      purpose: entityKind === "product" ? "item" : null,
    }) satisfies InferInsertModel<typeof entityAttachment>,
  sortOrderUpdate: (sortOrder) => ({ sortOrder }),
});

export async function associateUploadedImages<
  TTable extends ImageJoinTable,
  TParentColumn extends AnyColumn,
>(
  dbOrTx: RepositoryQueryClient,
  binding: ImageJoinBinding<TTable, TParentColumn>,
  parentId: GetColumnData<TParentColumn>,
  imageIds: ImageId[],
  startSortOrder = 0,
  options: { pendingActivatedByCaller?: true } = {},
): Promise<void> {
  const requestedIds = [...new Set(imageIds)];
  if (requestedIds.length === 0) {
    return;
  }

  const availableRows = await dbOrTx
    .select({
      id: image.id,
      status: image.status,
      storageStatus: image.storageStatus,
    })
    .from(image)
    .where(and(inArray(image.id, requestedIds), notDeleted(image)));
  const unavailableIds = requestedIds.filter((id) => {
    const row = availableRows.find((candidate) => candidate.id === id);
    return (
      row === undefined ||
      row.status === "FAILED" ||
      row.storageStatus === "missing" ||
      row.storageStatus === "metadata_mismatch"
    );
  });
  if (unavailableIds.length > 0) {
    throw createAppError(
      "REFERENCED_RECORD_MISSING",
      `Cannot attach unavailable images: ${unavailableIds.join(", ")}`,
    );
  }
  const unverifiedIds = options.pendingActivatedByCaller
    ? []
    : availableRows
        .filter((row) => row.status !== "UPLOADED")
        .map((row) => row.id);
  if (unverifiedIds.length > 0) {
    throw createAppError(
      "IMAGE_ATTACH_FAILED",
      `Cannot attach staged uploads whose bytes were never verified: ${unverifiedIds.join(", ")}`,
    );
  }

  const joinTable: ImageJoinTable = binding.table;
  const activeRows = await dbOrTx
    .select({ imageId: sql<ImageId>`${joinTable.imageId}` })
    .from(joinTable)
    .where(
      and(
        eq(binding.parentIdColumn, parentId),
        inArray(joinTable.imageId, requestedIds),
        notDeleted(joinTable),
      ),
    );
  const activeIds = new Set(activeRows.map(({ imageId }) => imageId));
  const newIds = requestedIds.filter((imageId) => !activeIds.has(imageId));

  if (newIds.length > 0) {
    const appendSortOrder = Math.max(
      startSortOrder,
      await nextImageSortOrder(dbOrTx, binding, parentId),
    );
    await dbOrTx
      .insert(binding.table)
      .values(
        newIds.map((imageId, index) =>
          binding.insertRow(parentId, imageId, appendSortOrder + index),
        ),
      )
      .onConflictDoNothing();
  }
}

/**
 * Persist an explicit display order for an entity's images: each id in
 * `orderedImageIds` gets `sortOrder = index` (first = cover). Ids not listed
 * keep their existing sortOrder.
 *
 * `orderedImageIds` is typed `ImageId[]`, not `string[]`: every caller already
 * resolves the public `IMG-` shortcodes it receives (via `resolveAllPresent`)
 * before reaching here, since `joinTable.imageId` is an unbranded uuid column.
 * The brand turns a future caller that forgets that resolution into a compile
 * error instead of a silent `invalid input syntax for type uuid` at runtime.
 */
export async function applyImageOrder<
  TTable extends ImageJoinTable,
  TParentColumn extends AnyColumn,
>(
  dbOrTx: RepositoryQueryClient,
  binding: ImageJoinBinding<TTable, TParentColumn>,
  parentId: GetColumnData<TParentColumn>,
  orderedImageIds: ImageId[],
): Promise<void> {
  for (const [sortOrder, imageId] of orderedImageIds.entries()) {
    await dbOrTx
      .update(binding.table)
      .set(binding.sortOrderUpdate(sortOrder))
      .where(
        and(
          eq(binding.parentIdColumn, parentId),
          eq(binding.table.imageId, imageId),
          notDeleted(binding.table),
        ),
      );
  }
}

/**
 * Next free sortOrder for an entity's images — used so newly associated
 * images append after the existing ones instead of colliding at 0.
 */
export async function nextImageSortOrder<
  TTable extends ImageJoinTable,
  TParentColumn extends AnyColumn,
>(
  dbOrTx: RepositoryQueryClient,
  binding: ImageJoinBinding<TTable, TParentColumn>,
  parentId: GetColumnData<TParentColumn>,
): Promise<number> {
  const joinTable: ImageJoinTable = binding.table;
  const [row] = await dbOrTx
    .select({ max: sql<number | null>`max(${joinTable.sortOrder})` })
    .from(joinTable)
    .where(and(eq(binding.parentIdColumn, parentId), notDeleted(joinTable)));
  return (row?.max ?? -1) + 1;
}

/**
 * Batch update multiple records using SQL CASE WHEN pattern.
 * 99% reduction in database round-trips vs individual UPDATEs.
 *
 * Automatically chunks large batches to avoid query size limits.
 * Updates all specified fields plus updatedAt timestamp.
 */
const batchUpdateValueSchema = z.json().optional();

const updateValueAt = <TUpdate extends { id: string }>(
  update: TUpdate,
  columnName: string,
): JSONType | undefined => {
  const entry = Object.entries(update).find(([key]) => key === columnName);
  return batchUpdateValueSchema.parse(entry?.[1]);
};

const isNumericUpdateValue = (value: JSONType | undefined): value is number =>
  typeof value === "number";

type JsonContainer = Extract<JSONType, readonly JSONType[] | object>;

const isJsonContainer = (value: JSONType | undefined): value is JsonContainer =>
  value !== null && typeof value === "object";

export async function batchUpdateWithCaseWhen<TUpdate extends { id: string }>(
  dbOrTx: RepositoryQueryClient,
  table: PgTable,
  updates: TUpdate[],
  options: { chunkSize?: number; touchUpdatedAt?: boolean } = {},
): Promise<number> {
  if (updates.length === 0) return 0;
  const { chunkSize = 250, touchUpdatedAt = true } = options;

  return withTrace(TraceNames.db("batchUpdateWithCaseWhen"), async (span) => {
    span.setAttribute("db.table", getTableName(table));
    span.setAttribute("db.total_updates", updates.length);

    let totalUpdated = 0;

    for (let i = 0; i < updates.length; i += chunkSize) {
      const batch = updates.slice(i, i + chunkSize);

      const columnNames = [
        ...new Set(
          batch.flatMap((update) =>
            Object.keys(update).filter((k) => k !== "id"),
          ),
        ),
      ];

      const caseStatements: SQL[] = [];

      for (const columnName of columnNames) {
        // When all rows set the column to NULL, use simple SET column = NULL.
        // CASE WHEN with only NULL branches produces an untyped expression
        // that can fail type resolution for typed columns like real/float4.
        const presentCells = batch.flatMap((update) => {
          if (!Object.hasOwn(update, columnName)) return [];
          const value = updateValueAt(update, columnName);
          return value === undefined ? [] : [{ id: update.id, value }];
        });
        if (presentCells.length === 0) continue;

        const allPresent = presentCells.length === batch.length;
        const allNull =
          allPresent && presentCells.every(({ value }) => value === null);

        if (allNull) {
          caseStatements.push(sql`${sql.identifier(columnName)} = NULL`);
          continue;
        }

        const cases: SQL[] = [];

        for (const { id, value } of presentCells) {
          // Cast values to head off Postgres type inference issues inside CASE:
          //   - numbers → ::double precision (preserves sparse ranks; float4 columns coerce on assignment)
          //   - objects/arrays → JSON-encoded ::jsonb (jsonb columns, e.g.
          //     location.valuation). node-postgres would bind a bare object as
          //     untyped text, which Postgres can't coerce inside a CASE branch.
          //   - strings/other → bound as-is (text).
          const typedValue = isNumericUpdateValue(value)
            ? sql`${value}::double precision`
            : value === null
              ? sql`NULL`
              : isJsonContainer(value)
                ? sql`${JSON.stringify(value)}::jsonb`
                : sql`${value}`;
          cases.push(
            sql`WHEN ${sql.identifier("id")} = ${id} THEN ${typedValue}`,
          );
        }

        caseStatements.push(
          sql`${sql.identifier(columnName)} = CASE ${sql.join(cases, sql` `)} ELSE ${sql.identifier(columnName)} END`,
        );
      }

      if (touchUpdatedAt)
        caseStatements.push(sql`${sql.identifier("updatedAt")} = NOW()`);

      if (caseStatements.length === 0) {
        totalUpdated += batch.length;
        continue;
      }

      const ids = batch.map((u) => u.id);

      await dbOrTx.execute(sql`
        UPDATE ${table}
        SET ${sql.join(caseStatements, sql`, `)}
        WHERE ${sql.identifier("id")} = ANY(${columnArrayParam(ids)})
      `);

      totalUpdated += batch.length;
    }

    span.setAttribute(
      "db.chunks_executed",
      Math.ceil(updates.length / chunkSize),
    );
    span.setAttribute("db.total_updated", totalUpdated);

    return totalUpdated;
  });
}
