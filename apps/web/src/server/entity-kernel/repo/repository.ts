// Keep this re-export before lifecycle imports: image writers initialize during their import cycle.
export {
  defineMutationWriter,
  savedAuthoredColumns,
  type MutationReceipt,
} from "./mutation-writer";

import type { ActorContext } from "@cubby/schemas/context";
import { entitySchema } from "@cubby/schemas/entity";
import { entityFieldModels } from "@cubby/schemas/entity-fields";
/**
 * One repository shape for every kernel entity.
 *
 * `defineRepository(entity, spec)` is the whole kernel binding: the generated
 * binding module (`entity-kernel-runtime.gen.ts`) imports each entity's
 * repository export and hands it to the kernel as is. Methods take the kernel
 * context natively (`(ctx, …)`); everything a declaration already says is
 * derived rather than restated:
 *
 * - schemas are supplied by the canonical per-entity module, and sort comes from
 *   the generated roster;
 * - the kernel actions come from the declaration (`lifecycle: "readOnly"`
 *   exposes get/list only, whatever the spec supplies);
 * - every read — a page, a selected projection, the single-record get and
 *   the declared totals — goes through the entity's `scaffold` port;
 * - `delete` blocks incoming references by default; explicit `lifecycle.delete`
 *   dispositions and `deleteHooks` own domain exceptions;
 * - a create/update that returns the bare output has its internal id
 *   resolved from the output's public id.
 *
 * The kernel owns the write transaction: create/update run inside
 * `writeWithProjections` and delete inside `executeDeleteWithEffects`, and a
 * repository receives that transaction-bound `ctx.db` (services rebound to
 * it). A repository never opens a transaction on another handle — a
 * pool-bound statement against a row the kernel's transaction holds waits
 * forever (docs/agents/domain-rules.md). Nested `withTransaction` calls on
 * `ctx.db` become savepoints.
 */
import type { OperationDisposition } from "@cubby/schemas/entity-integrity";
import {
  type AuditableEntity,
  entityManifest,
  isAuditableEntity,
  isGalleryEntity,
  type ShortcodeEntity,
} from "@cubby/schemas/entity-manifest";
import { generatedEntitySort } from "@cubby/schemas/entity-sort";
import {
  ENTITY_LABEL,
  ENTITY_NOT_FOUND_REASON,
  type EntityId,
  parseEntityId,
} from "@cubby/schemas/identifiers";
import { minorToMoney } from "@cubby/shared";
import {
  and,
  eq,
  getTableColumns,
  type AnyColumn,
  type InferSelectModel,
} from "drizzle-orm";
import type { PgTable, PgUpdateSetSource } from "drizzle-orm/pg-core";
import { type output as ZodOutput, type ZodSchema, type ZodType, z } from "zod";

import type { ListReadRow } from "~/entity/model/list-read-fields";
import {
  holdFieldsValues,
  settleFieldEdits,
  splitFieldsValues,
} from "~/server/ai/fields/repo/field-decisions";
import { fieldsPlanOf } from "~/server/ai/fields/repo/plan";
import type { Database, DrizzleTransaction } from "~/server/db";
import { INCOMING_EDGES } from "~/server/db/entity-incoming-edges";
import {
  databaseForTransaction,
  withTransactionOn,
} from "~/server/db/helpers/core";
import { galleryBinding, updateLiveAndReturn } from "~/server/db/helpers/crud";
import { notDeleted } from "~/server/db/helpers/predicates";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import type {
  EntityKernelContext,
  EntityKernelDeleteResult,
  EntityLifecycleContract,
  EntityMergePort,
  EntityRepository,
  EntityRepositoryWriteResult,
  EntitySortContract,
} from "~/server/entity-kernel/adapter";
import { deletedWithImages } from "~/server/entity-kernel/adapter";
import { createAppError } from "~/server/errors/app-error";
import type {
  EntitySchemaBindingEntity,
  EntitySchemaBindingMap,
} from "~/server/generated/entity-bindings.gen";
import { generatedEntityKernelContractCases } from "~/server/generated/entity-kernel-entities.gen";
import {
  computeChanges,
  logAuditEntry,
} from "~/server/generic/audit-log/repo/audit-log";
import { recordChange } from "~/server/generic/changes/repo/change";
import type { ListReader } from "~/server/generic/list/repo/field-compiler";
import type { EntityListScaffold } from "~/server/generic/list/repo/list";
import { type RemovableEntity } from "~/server/generic/removal/repo/core";
import { executeDeleteWithEffects } from "~/server/generic/removal/repo/delete-effects";
import type { DeleteHooks } from "~/server/generic/removal/repo/dispositions";
import {
  resolveLiveShortcode,
  resolveOrThrow,
} from "~/server/generic/shortcode/repo/shortcode-resolver";
import {
  insertWithShortcode,
  type ShortcodeInsertValues,
} from "~/server/generic/shortcode/repo/shortcode-utils";
import {
  enterHouseholdGate,
  entityGateLane,
  changed,
} from "~/server/kernel/api";

import {
  defineMutationWriter,
  savedAuthoredColumns,
  type MutationReceipt,
} from "./mutation-writer";
import { isGalleryStoredWrite } from "./stored-writes";

/* -------------------------------------------------------------------------- */
/* Reads                                                                       */
/* -------------------------------------------------------------------------- */

type ReaderDb = Database | DrizzleTransaction;

/** A full-row entity read and audited update share the same live-row selection. */
type LiveEntityTable = PgTable & { id: AnyColumn; deletedAt: AnyColumn };
type ReadEntityTable = PgTable & { id: AnyColumn; deletedAt?: AnyColumn };

/** Full stored rows only; relation-loaded and custom projections keep their own fetcher. */
const createEntityRowFetcher =
  <T extends ReadEntityTable>(table: T) =>
  async (
    db: ReaderDb,
    id: string,
  ): Promise<InferSelectModel<T> | undefined> => {
    // SAFETY: every accepted concrete PgTable has a full column selection.
    const queryTable: PgTable = table;
    const rows = await repositoryQueries(db)
      .select(getTableColumns(queryTable))
      .from(queryTable)
      .where(and(eq(table.id, id), notDeleted(table)))
      .limit(1);
    // SAFETY: the explicit projection contains exactly this table's stored columns.
    const [row] = rows as InferSelectModel<T>[];
    return row;
  };

/** The scaffold reads a record reader runs: by public code and by id. */
type RecordScaffold = Pick<EntityListScaffold, "get" | "getByIds">;

type EntityReaderConfig<
  TRow,
  TOut,
  E extends ShortcodeEntity,
  TDb extends ReaderDb = Database,
> = {
  /** Drives the 404 message and the shortcode this reader resolves. */
  entity: E;
} & (
  | {
      /** The entity's declared read; a record is a one-row scaffold read. */
      scaffold: RecordScaffold;
      output: ZodType<TOut>;
      fetchById?: never;
      fromDB?: never;
    }
  | {
      scaffold?: never;
      output?: never;
      /** Relations-loaded fetch of a live row by id; `undefined` when absent. */
      fetchById: (db: TDb, id: EntityId<E>) => Promise<TRow | undefined>;
      /** DB row → API shape. Async to support mappers that do a follow-up query. */
      fromDB: (db: TDb, row: TRow) => TOut | Promise<TOut>;
    }
);

/**
 * The live-row read every repository shares: fetch by id (with relations) →
 * null-or-404 → map. A repository's `get` is its `getByShortcode`.
 *
 * `TDb` defaults to `Database`: `project`'s and `task`'s mappers fan out to
 * loaders typed `(db: Database, …)`, which `strictFunctionTypes` would force
 * to widen transitively; only a reader shared with an audited update
 * (`createEntityCrud`) instantiates the union.
 */
export function createEntityReader<
  TRow,
  TOut,
  E extends ShortcodeEntity,
  TDb extends ReaderDb = Database,
>(config: EntityReaderConfig<TRow, TOut, E, TDb>) {
  const getByIDOrNull = async (
    db: TDb,
    id: EntityId<E>,
    reader?: ListReader,
  ): Promise<TOut | null> => {
    if (config.scaffold) {
      const [row] = (
        await config.scaffold.getByIds(db, [id], undefined, reader)
      ).data;
      return row === undefined ? null : config.output.parse(row);
    }
    const row = await config.fetchById(db, id);
    return row ? config.fromDB(db, row) : null;
  };

  const getByID = async (
    db: TDb,
    id: EntityId<E>,
    reader?: ListReader,
  ): Promise<TOut> => {
    const result = await getByIDOrNull(db, id, reader);
    if (result === null) {
      throw createAppError(
        ENTITY_NOT_FOUND_REASON[config.entity],
        `${ENTITY_LABEL[config.entity]} ${id} not found`,
      );
    }
    return result;
  };

  const getByShortcode = async (
    db: TDb,
    shortcode: string,
    reader?: ListReader,
  ): Promise<TOut | null> => {
    if (config.scaffold) {
      const [row] = (
        await config.scaffold.get(db, [shortcode], undefined, reader)
      ).data;
      return row === undefined ? null : config.output.parse(row);
    }
    // `resolveLiveShortcode` pins the entity, so another entity's (valid) code
    // resolves to null here rather than to a uuid of the wrong type.
    const id = await resolveLiveShortcode(db, shortcode, config.entity);
    return id === null ? null : getByIDOrNull(db, id);
  };

  /** Ordinary creates publish through the canonical scaffold on the write transaction. */
  function createWriter<TInput, Full>(
    values: (
      tx: DrizzleTransaction,
      data: TInput,
    ) => ShortcodeInsertValues<E> | Promise<ShortcodeInsertValues<E>>,
    publish: (output: TOut, entityId: EntityId<E>) => Full,
  ) {
    const readCreated = async (
      db: ReaderDb,
      id: EntityId<E>,
    ): Promise<TOut> => {
      if (!config.scaffold)
        throw new Error("Ordinary creates require a declared scaffold read.");
      const [row] = (await config.scaffold.getByIds(db, [id])).data;
      return config.output.parse(row);
    };
    return defineMutationWriter({
      entity: config.entity,
      read: async (
        receipt: MutationReceipt<E>,
        db: ReaderDb,
        _data: TInput,
        _actor: ActorContext,
      ) => publish(await readCreated(db, receipt.entityId), receipt.entityId),
      write: async (
        readOutput,
        db: ReaderDb,
        data: TInput,
        actor: ActorContext,
      ) =>
        withTransactionOn(db, async (tx) => {
          await enterKernelWrite(tx, config.entity);
          // A created record's `fields` columns are the creator's decisions,
          // which the kernel applies; the insert leaves them DEFAULT.
          const fields = holdFieldsValues(
            config.entity,
            await values(tx, data),
            "create",
          );
          const inserted = fields.values;
          const row = await insertWithShortcode(tx, config.entity, inserted);
          const identity = z
            .object({ id: z.string(), shortcode: z.string() })
            .parse(row);
          const entityId = parseEntityId(config.entity, identity.id);
          if (isAuditableEntity(config.entity)) {
            await logAuditEntry(tx, actor, {
              entityKind: config.entity,
              entityId,
              action: "create",
            });
          }
          await emitEntityWrite(tx, {
            entity: config.entity,
            table: entityManifest[config.entity].dbTable,
            id: entityId,
            columns: Object.keys(inserted),
            created: true,
            after: row,
          });
          await fields.settle(tx, actor, { ...row, id: entityId });
          const detachedImageKeys = await syncOrdinaryGallery(
            tx,
            config.entity,
            values,
            entityId,
            data,
          );
          return readOutput(
            {
              entityId,
              shortcode: identity.shortcode,
              savedColumns: savedAuthoredColumns(row, inserted),
              ...(detachedImageKeys ? { detachedImageKeys } : {}),
            },
            async () =>
              withDetachedImages(
                publish(await readCreated(tx, entityId), entityId),
                detachedImageKeys,
              ),
          );
        }),
    });
  }

  return { getByID, getByIDOrNull, getByShortcode, createWriter };
}

const galleryEdits = z.object({
  pendingImageIds: z.array(z.string()).nullish(),
  removeImageIds: z.array(z.string()).nullish(),
  imageOrder: z.array(z.string()).nullish(),
});

/**
 * An ordinary writer of an entity that stores its own gallery hands the
 * request's image edits to the shared gallery sync in its transaction, the
 * same sequence every domain gallery writer runs. Returns the storage keys
 * of images it detached, for deletion after commit.
 */
async function syncOrdinaryGallery(
  tx: DrizzleTransaction,
  entity: string,
  writer: unknown,
  id: string,
  data: unknown,
): Promise<string[] | undefined> {
  if (!isGalleryStoredWrite(writer)) return undefined;
  const parsedEntity = entitySchema.parse(entity);
  if (!isGalleryEntity(parsedEntity)) return undefined;
  const edits = galleryEdits.parse(data);
  if (
    !edits.pendingImageIds?.length &&
    !edits.removeImageIds?.length &&
    !edits.imageOrder?.length
  )
    return undefined;
  // Loaded on use: image writers initialize during this module's import cycle.
  const { syncEntityImages } =
    await import("~/server/domains/image/repo/entity-image-sync");
  const { detachedImageKeys } = await syncEntityImages(
    tx,
    parsedEntity,
    galleryBinding(parsedEntity),
    id,
    edits,
  );
  return detachedImageKeys.length ? detachedImageKeys : undefined;
}

/** A writer's published result carries the images its gallery sync detached. */
const withDetachedImages = <Full>(
  full: Full,
  detachedImageKeys: string[] | undefined,
): Full =>
  detachedImageKeys && typeof full === "object" && full !== null
    ? { ...full, detachedImageKeys }
    : full;

/** Take the entity's lane write gate before locking rows, when the entity is gated. */
async function enterKernelWrite(
  tx: DrizzleTransaction,
  entity: string,
): Promise<void> {
  const lane = entityGateLane(entity);
  if (lane)
    await enterHouseholdGate(
      databaseForTransaction(tx),
      "member",
      undefined,
      lane,
    );
}

/**
 * Kernel keys for what an ordinary entity writer just wrote, in its own
 * transaction: a reconciler that reads one of these columns runs again, and
 * a created record starts its `fields` and `quality` scopes (ADR 0029
 * section 5). Loaded on use, so repositories do not load the kernel graph.
 */
async function emitEntityWrite(
  tx: DrizzleTransaction,
  write: {
    entity: string;
    table: PgTable | string | null;
    id: string;
    columns: readonly string[];
    created: boolean;
    /** The row before an update; its read-index keys are raised as it left them. */
    before?: object;
    after: object;
  },
): Promise<void> {
  if (!write.table) return;
  await changed(databaseForTransaction(tx), {
    table: write.table,
    ids: [write.id],
    columns: write.columns,
    entity: write.entity,
    created: write.created,
    before: write.before ? [{ ...write.before }] : [],
    after: [{ ...write.after }],
  });
}

/* -------------------------------------------------------------------------- */
/* Audited column update                                                       */
/* -------------------------------------------------------------------------- */

type EntityCrudConfig<
  TTable extends LiveEntityTable,
  TRow extends object,
  TOut,
  TUpdate,
  E extends AuditableEntity & ShortcodeEntity,
  TRelKey extends string,
> = EntityReaderConfig<TRow, TOut, E, ReaderDb> & {
  table: TTable;
  /** Column values to write; `before` is the live row, for derived values. */
  toUpdate: (
    data: TUpdate,
    before: InferSelectModel<TTable>,
  ) => PgUpdateSetSource<TTable>;
  /** Fields recorded in the audit diff: columns, or keys of `relations`. */
  auditUpdateFields: readonly (keyof InferSelectModel<TTable> | TRelKey)[];
  /**
   * Runs first in the update transaction, before the before-state is read:
   * take a row lock and refuse transitions that depend on the stored state.
   */
  prepare?: (
    tx: DrizzleTransaction,
    id: EntityId<E>,
    data: TUpdate,
  ) => Promise<void>;
  /**
   * Id sets that are audited as fields but are not columns of `table` (a link
   * set, a child list). `read` runs before and after the column UPDATE and
   * both snapshots join the diff; `write` applies the update's relation
   * changes between the first read and the UPDATE.
   */
  relations?: {
    read: (
      tx: DrizzleTransaction,
      id: EntityId<E>,
      data: TUpdate,
    ) => Promise<RelationSnapshot<TRelKey>>;
    write?: (
      tx: DrizzleTransaction,
      id: EntityId<E>,
      data: TUpdate,
    ) => Promise<void>;
  };
};

/**
 * The collections an entity's `relations` hook reports, keyed by audited
 * field: id sets or row lists, compared structurally by the audit diff.
 */
type RelationSnapshot<TKey extends string> = Partial<
  Record<TKey, readonly unknown[]>
>;

/** {@link createEntityReader} plus the diff-audited column update. */
export function createEntityCrud<
  TTable extends LiveEntityTable,
  TRow extends object,
  TOut,
  TUpdate,
  E extends AuditableEntity & ShortcodeEntity,
  TRelKey extends string = never,
>(config: EntityCrudConfig<TTable, TRow, TOut, TUpdate, E, TRelKey>) {
  const reader = createEntityReader<TRow, TOut, E, ReaderDb>(config);
  const fetchStoredRow = createEntityRowFetcher(config.table);
  /** Atomic before-state, column/relation writes, audit and reread; household updates use last-write-wins. */
  function update(
    db: ReaderDb,
    id: EntityId<E>,
    data: TUpdate,
    actor: ActorContext,
  ): Promise<TOut>;
  function update<TResult>(
    db: ReaderDb,
    id: EntityId<E>,
    data: TUpdate,
    actor: ActorContext,
    readOutput: (
      db: ReaderDb,
      receipt: MutationReceipt<E> & { shortcode: string },
    ) => Promise<TResult>,
  ): Promise<TResult>;
  function update<TResult>(
    db: ReaderDb,
    id: EntityId<E>,
    data: TUpdate,
    actor: ActorContext,
    readOutput?: (
      db: ReaderDb,
      receipt: MutationReceipt<E> & { shortcode: string },
    ) => Promise<TResult>,
  ): Promise<TOut | TResult> {
    return withTransactionOn(db, async (tx) => {
      // Take the entity's lane write gate before locking rows, when gated.
      await enterKernelWrite(tx, config.entity);
      await config.prepare?.(tx, id, data);
      const before = await fetchStoredRow(tx, id);
      if (!before) {
        throw createAppError(
          ENTITY_NOT_FOUND_REASON[config.entity],
          `${ENTITY_LABEL[config.entity]} ${id} not found`,
        );
      }
      const relationsBefore: RelationSnapshot<TRelKey> =
        (await config.relations?.read(tx, id, data)) ?? {};
      await config.relations?.write?.(tx, id, data);
      // `fields` columns are decisions the kernel applies; the rest is written here.
      const fieldsPlan = fieldsPlanOf(config.entity);
      const { authored: values, owned } = splitFieldsValues(
        fieldsPlan,
        config.toUpdate(data, before),
      );
      const written = Object.entries(values)
        .filter(([, value]) => value !== undefined)
        .map(([column]) => column);
      const updated = written.length
        ? await updateLiveAndReturn(tx, config.table, values, id)
        : before;
      if (written.length)
        await emitEntityWrite(tx, {
          entity: config.entity,
          table: config.table,
          id,
          columns: written,
          created: false,
          after: updated,
          before,
        });
      if (entityManifest[config.entity].auditable) {
        const relationsAfter: RelationSnapshot<TRelKey> =
          (await config.relations?.read(tx, id, data)) ?? {};
        // Audit values retain the same dollar-number shape as entity reads.
        const moneyFields = new Set<string>(
          entityFieldModels[config.entity].storage
            .filter((field) => field.specialized === "minor-unit-money")
            .map((field) => field.key),
        );
        const snapshot = (
          row: InferSelectModel<TTable> & RelationSnapshot<TRelKey>,
        ) => ({
          ...row,
          ...Object.fromEntries(
            Object.entries(row)
              .filter(([key]) => moneyFields.has(key))
              .map(([key, value]) => [
                key,
                value === null ? null : minorToMoney(z.bigint().parse(value)),
              ]),
          ),
        });
        const changes = computeChanges(
          snapshot({ ...before, ...relationsBefore }),
          snapshot({ ...before, ...updated, ...relationsAfter }),
          [...config.auditUpdateFields],
        );
        if (changes)
          await logAuditEntry(tx, actor, {
            entityKind: config.entity,
            entityId: id,
            action: "update",
            changes,
          });
        await settleFieldEdits(
          databaseForTransaction(tx),
          actor,
          fieldsPlan,
          id,
          before,
          owned,
          changes,
        );
      } else
        await settleFieldEdits(
          databaseForTransaction(tx),
          actor,
          fieldsPlan,
          id,
          before,
          owned,
        );
      // Re-read on `tx`: the new state is uncommitted, so another pool
      // connection would neither see it nor be free to.
      return readOutput
        ? readOutput(tx, {
            entityId: id,
            savedColumns: savedAuthoredColumns(updated, values),
            shortcode: z.object({ shortcode: z.string() }).parse(updated)
              .shortcode,
          })
        : reader.getByID(tx, id);
    });
  }

  function updateWriter<Selector, TInput, Full>(
    prepare: (
      tx: DrizzleTransaction,
      selector: Selector,
      data: TInput,
    ) => Promise<{ id: EntityId<E>; data: TUpdate }>,
    publish: (output: TOut, entityId: EntityId<E>) => Full,
  ) {
    return defineMutationWriter({
      entity: config.entity,
      read: async (
        receipt: MutationReceipt<E>,
        db: ReaderDb,
        _selector: Selector,
        _data: TInput,
        _actor: ActorContext,
      ) =>
        publish(await reader.getByID(db, receipt.entityId), receipt.entityId),
      write: async (
        readOutput,
        db: ReaderDb,
        selector: Selector,
        data: TInput,
        actor: ActorContext,
      ) =>
        withTransactionOn(db, async (tx) => {
          const prepared = await prepare(tx, selector, data);
          // The gallery is synced before the row's own update reads it back.
          const detachedImageKeys = await syncOrdinaryGallery(
            tx,
            config.entity,
            prepare,
            prepared.id,
            data,
          );
          return update(
            tx,
            prepared.id,
            prepared.data,
            actor,
            (readDb, receipt) =>
              readOutput(
                {
                  ...receipt,
                  ...(detachedImageKeys ? { detachedImageKeys } : {}),
                },
                async () =>
                  withDetachedImages(
                    publish(
                      await reader.getByID(readDb, receipt.entityId),
                      receipt.entityId,
                    ),
                    detachedImageKeys,
                  ),
              ),
          );
        }),
    });
  }

  return { ...reader, update, updateWriter };
}

/* -------------------------------------------------------------------------- */
/* defineRepository                                                            */
/* -------------------------------------------------------------------------- */

/** What a declared read takes from the kernel context. */
const readerOf = (ctx: EntityKernelContext): ListReader => ({
  actor: ctx.actorContext,
  usdaClient: ctx.usdaClient,
});

/** A `(db, …args, actor)` repository write as a kernel method `(ctx, …args)`. */
export const asActor = <
  TArgs extends readonly unknown[],
  TResult,
  TRead extends {
    entityId: string;
    output: ListReadRow;
    detachedImageKeys?: string[];
    warnings?: readonly string[];
  } = never,
>(
  fn: ((db: Database, ...args: [...TArgs, ActorContext]) => TResult) & {
    read?: (
      fields: readonly string[],
      db: Database,
      ...args: [...TArgs, ActorContext]
    ) => Promise<TRead>;
  },
) => {
  const run = (ctx: EntityKernelContext, ...args: TArgs): TResult =>
    fn(ctx.db, ...args, ctx.actorContext);
  const read = fn.read;
  return Object.assign(run, {
    read: read
      ? (fields: readonly string[], ctx: EntityKernelContext, ...args: TArgs) =>
          read(fields, ctx.db, ...args, ctx.actorContext)
      : undefined,
  });
};

type SchemasFor<E extends EntitySchemaBindingEntity> =
  EntitySchemaBindingMap[E];
type Present<S> = ZodOutput<Extract<S, ZodSchema>>;

type KernelEntity = keyof typeof generatedEntityKernelContractCases &
  EntitySchemaBindingEntity;

/**
 * A create/update result: the full write result, or the bare public output
 * whose `id` (shortcode) the repository resolves to the internal id.
 */
type Written<E extends KernelEntity> =
  | EntityRepositoryWriteResult<E, SchemasFor<E>>
  | ZodOutput<SchemasFor<E>["repositoryOutput"]>;

/** What an entity-specific delete reports; ids default to the requested. */
type DeleteOutcome = {
  /** Public ids actually removed, when that differs from the request. */
  removed?: readonly string[];
  detachedImageKeys?: string[];
  deletedImageShortcodes?: readonly string[];
} | void;

export type RepositorySpec<
  E extends KernelEntity,
  SMergeInput extends ZodSchema = z.ZodNever,
  SMergeOutput extends ZodSchema = z.ZodNever,
  TMergeItem = never,
  TMergeSummary = never,
> = {
  schemas: SchemasFor<E>;
  /** Explicit delete/merge policies override the reference-preserving delete default. */
  lifecycle?: EntityLifecycleContract;
  /** The entity's declared read: list pages, records, totals and facets. */
  scaffold: EntityListScaffold;
  createRead?: EntityRepository<E, SchemasFor<E>>["createRead"];
  updateRead?: EntityRepository<E, SchemasFor<E>>["updateRead"];
  updatePolicy?: { recordFields: readonly string[] };
  create?: ((
    ctx: EntityKernelContext,
    data: Present<SchemasFor<E>["createInput"]>,
  ) => Promise<Written<E>>) & {
    read?: (
      fields: readonly string[],
      ctx: EntityKernelContext,
      data: Present<SchemasFor<E>["createInput"]>,
    ) => Promise<EntityRepositoryWriteResult<E, SchemasFor<E>, ListReadRow>>;
  };
  update?: ((
    ctx: EntityKernelContext,
    id: ZodOutput<SchemasFor<E>["id"]>,
    data: Present<SchemasFor<E>["updateInput"]>,
  ) => Promise<Written<E>>) & {
    read?: (
      fields: readonly string[],
      ctx: EntityKernelContext,
      id: ZodOutput<SchemasFor<E>["id"]>,
      data: Present<SchemasFor<E>["updateInput"]>,
    ) => Promise<EntityRepositoryWriteResult<E, SchemasFor<E>, ListReadRow>>;
  };
  /**
   * An entity-specific delete. Omit it to delete by the declared
   * `lifecycle.delete` policy with `deleteHooks` and `afterDelete`.
   */
  delete?: (
    ctx: EntityKernelContext,
    ids: ZodOutput<SchemasFor<E>["id"]>[],
  ) => Promise<DeleteOutcome>;
  deleteHooks?: DeleteHooks<Extract<E, RemovableEntity>>;
  /** In-transaction follow-ups after the policy delete (projections, costs). */
  afterDelete?: (
    ctx: EntityKernelContext,
    ids: EntityId<Extract<E, RemovableEntity>>[],
  ) => Promise<void>;
  merge?: EntityMergePort<
    E,
    SMergeInput,
    SMergeOutput,
    TMergeItem,
    TMergeSummary
  >;
};

const sortFor = (entity: string): EntitySortContract => {
  // SAFETY: `generatedEntitySort` is keyed by `Entity`; a kernel entity
  // without a declared `model.sort` is refused on the next line.
  const declared = (
    generatedEntitySort as Record<
      string,
      {
        fields: readonly [string, ...string[]];
        default: string;
        direction: "asc" | "desc";
      }
    >
  )[entity];
  if (declared === undefined)
    throw new Error(`${entity} has no generated model.sort.`);
  return {
    fields: declared.fields,
    default: declared.default,
    direction: declared.direction,
  };
};

const publicIdSchema = z.object({ id: z.string() });
const isWriteResult = <E extends KernelEntity>(
  result: Written<E>,
): result is EntityRepositoryWriteResult<E, SchemasFor<E>> =>
  typeof result === "object" &&
  result !== null &&
  "output" in result &&
  "entityId" in result;

/**
 * Declare an entity's repository — and with it the kernel binding. See the
 * module header for what is derived from the declaration.
 */
export function defineRepository<
  const E extends KernelEntity,
  SMergeInput extends ZodSchema = z.ZodNever,
  SMergeOutput extends ZodSchema = z.ZodNever,
  TMergeItem = never,
  TMergeSummary = never,
>(
  entity: E,
  spec: RepositorySpec<E, SMergeInput, SMergeOutput, TMergeItem, TMergeSummary>,
) {
  const actions: readonly string[] =
    generatedEntityKernelContractCases[entity].actions;
  const declared = (action: string) => actions.includes(action);
  // SAFETY: only an auditable shortcode entity declares a delete, and
  // `repository.delete` below exists only for an entity that declares one.
  const removable = entity as Extract<E, RemovableEntity>;
  // Generic deletion preserves referenced records: only explicit domain policies
  // can detach, cascade, or retain a different incoming-edge disposition.
  const lifecycle: EntityLifecycleContract = spec.lifecycle ?? {
    delete: declared("delete")
      ? Object.fromEntries(
          Object.keys(INCOMING_EDGES[removable]).map((edge) => [
            edge,
            {
              effect: "block",
              code: "referenced-record",
              description: `Remove the ${edge} reference before deleting this record.`,
            } satisfies OperationDisposition,
          ]),
        )
      : {},
  };

  const written = async (
    ctx: EntityKernelContext,
    result: Written<E>,
  ): Promise<EntityRepositoryWriteResult<E, SchemasFor<E>>> => {
    if (isWriteResult(result)) return result;
    const { id } = publicIdSchema.parse(result);
    return {
      output: result,
      // SAFETY: a kernel entity with a create/update contract is a shortcode
      // entity (the compiler refuses a contract without one).
      entityId: (await resolveOrThrow(
        ctx.db,
        entity as E & ShortcodeEntity,
        id,
      )) as EntityId<E>,
    };
  };

  /** The delete inside the kernel's transaction, as kernel references. */
  const deleteInTransaction = async (
    ctx: EntityKernelContext,
    ids: ZodOutput<SchemasFor<E>["id"]>[],
  ): Promise<EntityKernelDeleteResult> => {
    if (spec.delete) {
      const outcome = await spec.delete(ctx, ids);
      return {
        deletedReferences: deletedWithImages(
          entity,
          outcome?.removed ?? ids,
          outcome?.deletedImageShortcodes ?? [],
        ),
        detachedImageKeys: outcome?.detachedImageKeys,
      };
    }
    // Removal loads entity repositories; importing it while readers initialize
    // creates a repository -> removal -> image -> repository cycle.
    const { deleteByPolicy } =
      await import("~/server/generic/removal/repo/dispositions");
    const result = await deleteByPolicy(ctx.db, {
      entity: removable,
      policy: lifecycle.delete,
      shortcodes: ids,
      actor: ctx.actorContext,
      ...spec.deleteHooks,
    });
    await spec.afterDelete?.(ctx, result.ids);
    return {
      deletedReferences: deletedWithImages(
        entity,
        ids,
        result.deletedImageShortcodes,
      ),
      detachedImageKeys: result.detachedImageKeys,
    };
  };

  const { create, update, merge, scaffold } = spec;
  const listRead: EntityRepository<E, SchemasFor<E>>["listRead"] = async (
    ctx,
    filters,
    sorts,
    pagination,
    projection,
    includeCount = true,
    includeSummaries = true,
  ) => {
    const [page, summary] = await Promise.all([
      scaffold.read(ctx.db, {
        filters,
        sorts,
        pagination,
        projection,
        includeCount,
        includeMetrics: includeSummaries,
        reader: readerOf(ctx),
      }),
      projection !== undefined && includeSummaries
        ? scaffold.totalSummary(ctx.db, filters)
        : undefined,
    ]);
    return summary === undefined ? page : { ...page, ...summary };
  };
  const read: EntityRepository<E, SchemasFor<E>>["read"] = (
    ctx,
    ids,
    projection,
  ) => scaffold.get(ctx.db, ids, projection, readerOf(ctx));
  const repository: EntityRepository<E, SchemasFor<E>> = {
    scaffold,
    updatePolicy: spec.updatePolicy,
    listRead,
    read,
    get: async (ctx, id) => {
      const [row] = (await read(ctx, [id])).data;
      // SAFETY: the binding's repositoryDetail schema is SchemasFor<E>'s; the
      // generated record widens it to the union across entities.
      return row === undefined
        ? null
        : (spec.schemas.repositoryDetail.parse(row) as ZodOutput<
            SchemasFor<E>["repositoryDetail"]
          >);
    },
  };
  // Only the actions the declaration grants reach the kernel; a readOnly
  // entity's spec may still carry methods its own workflows use.
  if (declared("create") && create)
    repository.create = async (ctx, data) =>
      written(ctx, await create(ctx, data));
  if (declared("create") && create) {
    const read = create.read;
    repository.createRead =
      spec.createRead ??
      (read ? (ctx, data, fields) => read(fields, ctx, data) : undefined);
    if (!repository.createRead)
      throw new Error(`${entity}.create requires a final-output reader`);
  }
  if (declared("update") && update)
    repository.update = async (ctx, id, data) =>
      written(ctx, await update(ctx, id, data));
  if (declared("update") && update) {
    const read = update.read;
    repository.updateRead =
      spec.updateRead ??
      (read
        ? (ctx, id, data, fields) => read(fields, ctx, id, data)
        : undefined);
    if (!repository.updateRead)
      throw new Error(`${entity}.update requires a final-output reader`);
  }
  if (declared("delete"))
    repository.delete = async (ctx, ids) => {
      // Every DB touch inside the delete goes through the transaction-bound
      // context (a pool-bound service UPDATE on a row this transaction locked
      // waits forever), and queue publications wait for the commit.
      const { result, affectedEdges } = await executeDeleteWithEffects(
        ctx.db,
        removable,
        ids,
        lifecycle.delete,
        async (transactionDb) => {
          const result = await deleteInTransaction(
            {
              ...ctx,
              db: transactionDb,
              services: {
                ...ctx.services,
                recipeCosting: ctx.services.recipeCosting.bindTo(transactionDb),
              },
            },
            ids,
          );
          // Keep change intent inside the snapshot owner so isolation and
          // serialization retries cover deletion and its required work together.
          await recordChange(transactionDb, {
            kind: "source",
            categories: [entity],
          });
          return result;
        },
      );
      return { ...result, affectedEdges };
    };

  const mergeOperation =
    declared("merge") && merge
      ? {
          execute: async <TInput>(ctx: EntityKernelContext, input: TInput) => {
            const result = await merge.execute(ctx, merge.input.parse(input));
            const output = merge.output.parse(result.output);
            return {
              ...result,
              item: merge.item(output),
              mergeSummary: merge.summary(output),
            };
          },
          /** The survivor re-read after a merge-time survivor update. */
          readKeeper: (ctx: EntityKernelContext, keepId: string) =>
            repository.get(
              ctx,
              // SAFETY: the binding's id schema is SchemasFor<E>'s; the
              // generated record widens it to the union across entities.
              spec.schemas.id.parse(keepId) as ZodOutput<SchemasFor<E>["id"]>,
            ),
          blockers: async (
            ctx: EntityKernelContext,
            input: { keepId: string; mergeIds: string[] },
          ) =>
            merge.blockers ? merge.blockers(ctx, merge.input.parse(input)) : [],
        }
      : null;

  return {
    entity,
    lifecycle,
    repository,
    mergeOperation,
    schemas: spec.schemas,
    get sort(): EntitySortContract {
      return sortFor(entity);
    },
  };
}
