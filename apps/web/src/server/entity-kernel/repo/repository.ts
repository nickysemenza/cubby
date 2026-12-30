// Keep this re-export before lifecycle imports: image writers initialize during their import cycle.
export {
  defineMutationWriter,
  readMutationById,
  savedAuthoredColumns,
  type MutationReceipt,
} from "./mutation-writer";

import type { ActorContext } from "@cubby/schemas/context";
import { dateRangeFromDates } from "@cubby/schemas/date-range";
import { entitySchema } from "@cubby/schemas/entity";
import {
  type DateRangeField,
  entityFieldModels,
} from "@cubby/schemas/entity-fields";
import { generatedEntityListFields } from "@cubby/schemas/entity-list-fields";
/**
 * One repository shape for every kernel entity.
 *
 * `defineRepository(entity, spec)` is the whole kernel binding: the generated
 * loader module (`entity-loaders.gen.ts`) lazily imports each entity's
 * repository export on demand and hands it to the kernel as is. Methods take the kernel
 * context natively (`(ctx, …)`); everything a declaration already says is
 * derived rather than restated:
 *
 * - schemas are supplied by the canonical per-entity module, and sort comes from
 *   the generated roster;
 * - the kernel actions come from the declaration (`lifecycle: "readOnly"`
 *   exposes get/list only, whatever the spec supplies);
 * - every read — a page, a selected projection, the single-record get and
 *   the declared totals — goes through the entity's `scaffold` port;
 * - lifecycle policies come from the declared edges for each enabled operation;
 * - writes return the saved entity id with the requested response fields.
 *
 * The kernel owns the write transaction: create/update run inside
 * `writeWithProjections` and delete inside `executeDeleteWithEffects`, and a
 * repository receives that transaction-bound `ctx.db` (services rebound to
 * it). A repository never opens a transaction on another handle — a
 * pool-bound statement against a row the kernel's transaction holds waits
 * forever (docs/agents/domain-rules.md). Nested `withTransaction` calls on
 * `ctx.db` become savepoints.
 */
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
import { minorToMoney } from "@cubby/schemas/values/money";
import {
  and,
  eq,
  getTableColumns,
  type AnyColumn,
  type InferSelectModel,
} from "drizzle-orm";
import type { PgTable, PgUpdateSetSource } from "drizzle-orm/pg-core";
import { isEqual } from "es-toolkit";
import { type output as ZodOutput, type ZodSchema, type ZodType, z } from "zod";

import {
  holdFieldsValues,
  settleFieldEdits,
} from "~/server/ai/fields/repo/field-decisions";
import { fieldsPlanOf } from "~/server/ai/fields/repo/plan";
import type { Database, DrizzleTransaction } from "~/server/db";
import { declaredPolicy } from "~/server/db/entity-incoming-edges";
import {
  databaseForTransaction,
  withTransactionOn,
} from "~/server/db/helpers/core";
import { galleryBinding, updateLiveAndReturn } from "~/server/db/helpers/crud";
import { notDeleted } from "~/server/db/helpers/predicates";
import { acquireMoneyLock, isMoneyEntity } from "~/server/db/money-lock";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import type {
  EntityKernelContext,
  EntityKernelDeleteResult,
  EntityLifecycleContract,
  EntityMergePort,
  EntityRepository,
  EntitySortContract,
} from "~/server/entity-kernel/adapter";
import { deletedWithImages } from "~/server/entity-kernel/adapter";
import { loadImageWriteHooks } from "~/server/entity-kernel/plugins";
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
import type { HierarchyEntity } from "~/server/generic/list/repo/hierarchy";
import type { EntityListScaffold } from "~/server/generic/list/repo/list";
import { type RemovableEntity } from "~/server/generic/removal/repo/core";
import { executeDeleteWithEffects } from "~/server/generic/removal/repo/delete-effects";
import type { DeleteHooks } from "~/server/generic/removal/repo/dispositions";
import { resolveLiveShortcode } from "~/server/generic/shortcode/repo/shortcode-resolver";
import {
  insertWithShortcode,
  type ShortcodeInsertValues,
} from "~/server/generic/shortcode/repo/shortcode-utils";

import {
  defineMutationWriter,
  savedAuthoredColumns,
  type MutationReceipt,
} from "./mutation-writer";
import { isGalleryStoredWrite, type UnsavedLinks } from "./stored-writes";
import { assertTreeMove, keptOnDetach, type TreePolicy } from "./tree-writes";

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
    lock: boolean,
  ): Promise<InferSelectModel<T> | undefined> => {
    // SAFETY: every accepted concrete PgTable has a full column selection.
    const queryTable: PgTable = table;
    const query = repositoryQueries(db)
      .select(getTableColumns(queryTable))
      .from(queryTable)
      .where(and(eq(table.id, id), notDeleted(table)))
      .limit(1);
    const rows = await (lock ? query.for("no key update") : query);
    // SAFETY: the explicit projection contains exactly this table's stored columns.
    const [row] = rows as InferSelectModel<T>[];
    return row;
  };

/** The scaffold reads a record reader runs: by public code and by id. */
type RecordScaffold = Pick<EntityListScaffold, "get" | "getByIds">;

/**
 * An entity's own rules, run inside its ordinary writers' transaction. They
 * are methods so that a rule may name its own row type.
 */
export type WriteRules<Row extends object = object> = {
  /** Values the write implies beyond the ones sent; `before` is null on create. */
  stamp?(values: Partial<Row>, before: Row | null): Partial<Row>;
  /** Refuse a stored state, after the row is written; `before` as above. */
  check?(
    tx: DrizzleTransaction,
    id: string,
    values: Partial<Row>,
    before: Row | null,
  ): Promise<void>;
};

/** Effects another feature runs before an update, under the row's lock. */
export type UpdateHooks<Id> = {
  beforeUpdate?: (tx: DrizzleTransaction, id: Id) => Promise<void>;
};

const stamped = <V extends object>(
  rules: WriteRules | undefined,
  values: V,
  before: object | null,
): V => ({
  ...values,
  // SAFETY: a rule stamps this entity's own columns.
  ...rules?.stamp?.({ ...values }, before && { ...before }),
});

/**
 * Link sets an entity's writes replace, keyed by field and audited like its
 * columns. `read` runs around `write`, and leaves out a set `data` does not
 * name.
 */
type WriteRelations<E extends ShortcodeEntity, TRelKey extends string> = {
  read(
    tx: DrizzleTransaction,
    id: EntityId<E>,
    data: object,
  ): Promise<RelationSnapshot<TRelKey>>;
  write(tx: DrizzleTransaction, id: EntityId<E>, data: object): Promise<void>;
};

type RelationSnapshot<TKey extends string> = Partial<Record<TKey, unknown>>;

/** Fails to compile when a write carries a link set nothing saves. */
type SavesLinks<Values, TRelKey extends string> = [
  UnsavedLinks<Values, TRelKey>,
] extends [never]
  ? unknown
  : { linkSetsWithoutRelations: UnsavedLinks<Values, TRelKey> };

type EntityReaderConfig<
  TRow,
  TOut,
  E extends ShortcodeEntity,
  TDb extends ReaderDb = Database,
  TRelKey extends string = never,
> = {
  /** Drives the 404 message and the shortcode this reader resolves. */
  entity: E;
  /** What the declaration cannot say about this entity's writes. */
  rules?: WriteRules;
  /** The shape `model.hierarchy` allows; checked when a write sets the parent. */
  tree?: TreePolicy;
  relations?: WriteRelations<E, TRelKey>;
  /** Refuse a photo code that names no live image; the default ignores it. */
  unknownImages?: "refuse";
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
  TRelKey extends string = never,
>(config: EntityReaderConfig<TRow, TOut, E, TDb, TRelKey>) {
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
  function createWriter<TInput, Full, V extends ShortcodeInsertValues<E>>(
    values: ((tx: DrizzleTransaction, data: TInput) => V | Promise<V>) &
      SavesLinks<V, TRelKey>,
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
            stamped(config.rules, await values(tx, data), null),
            "create",
          );
          if (config.tree)
            await assertTreeMove(
              tx,
              hierarchyEntity(config.entity),
              config.tree,
              null,
              { ...fields.values },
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
          await fields.settle(tx, actor, { ...row, id: entityId });
          await config.relations?.write(tx, entityId, inserted);
          await config.rules?.check?.(tx, entityId, inserted, null);
          const detachedImageKeys = await ordinaryGallerySync(
            config,
            values,
            data,
          )?.(tx, entityId);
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
 * same sequence every domain gallery writer runs. Undefined when the request
 * edits no photos. The sync returns the storage keys of images it detached,
 * for deletion after commit.
 */
function ordinaryGallerySync(
  { entity, unknownImages }: { entity: string; unknownImages?: "refuse" },
  writer: unknown,
  data: unknown,
):
  | ((tx: DrizzleTransaction, id: string) => Promise<string[] | undefined>)
  | undefined {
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
  return async (tx, id) => {
    // Loaded on use: image writers initialize during this module's import cycle.
    const { syncEntityImages } = await loadImageWriteHooks();
    const { detachedImageKeys } = await syncEntityImages(
      tx,
      parsedEntity,
      galleryBinding(parsedEntity),
      id,
      edits,
      { unresolved: unknownImages === "refuse" ? "throw" : "drop" },
    );
    return detachedImageKeys.length ? detachedImageKeys : undefined;
  };
}

/** Standard full readback. Ingredient imports publish just the record. */
export const writerResult = <T, Id>(output: T, entityId: Id) => ({
  output,
  entityId,
});

/** A writer's published result carries the images its gallery sync detached. */
const withDetachedImages = <Full>(
  full: Full,
  detachedImageKeys: string[] | undefined,
): Full =>
  detachedImageKeys && typeof full === "object" && full !== null
    ? { ...full, detachedImageKeys }
    : full;

/** Only an entity that declares `model.hierarchy` takes a tree policy. */
function hierarchyEntity(entity: ShortcodeEntity): HierarchyEntity {
  if (generatedEntityListFields[entity].hierarchy === null)
    throw new Error(`${entity} declares no model.hierarchy`);
  // SAFETY: the declaration above is what HierarchyEntity lists.
  return entity as HierarchyEntity;
}

/** Date-range fields as the API reads them, from the two columns each stores. */
const storedDateRanges = (
  entity: ShortcodeEntity,
  row: Readonly<Record<string, unknown>>,
) =>
  Object.fromEntries(
    entityFieldModels[entity].fields.flatMap(({ key, dateRange }) =>
      dateRange
        ? [
            [
              key,
              dateRangeFromDates(
                z.string().nullable().parse(row[dateRange.start]),
                z.string().nullable().parse(row[dateRange.end]),
              ),
            ],
          ]
        : [],
    ),
  );

/** Money entities serialize under the money lock before locking rows. */
async function enterKernelWrite(
  tx: DrizzleTransaction,
  entity: string,
): Promise<void> {
  if (isMoneyEntity(entity)) await acquireMoneyLock(tx);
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
> = EntityReaderConfig<TRow, TOut, E, ReaderDb, TRelKey> & {
  table: TTable;
  /** Hold the row from the before-read, so a waiting writer sees the last one's values. */
  lock?: true;
  /** Column values to write; `before` is the live row, for derived values. */
  toUpdate: (
    data: TUpdate,
    before: InferSelectModel<TTable>,
  ) => PgUpdateSetSource<TTable>;

  /**
   * Runs first in the update transaction, before the before-state is read:
   * take a row lock and refuse transitions that depend on the stored state.
   */
  prepare?: (
    tx: DrizzleTransaction,
    id: EntityId<E>,
    data: TUpdate,
  ) => Promise<void>;
} & AuditFields<
    (typeof entityFieldModels)[E]["audit"][number],
    keyof InferSelectModel<TTable> | TRelKey | DateRangeField<E>
  >;

// Only default to the generated roster if every entry is available in the audit snapshot.
type AuditFields<Field, Key> = [Field] extends [Key]
  ? { auditUpdateFields?: readonly Key[] }
  : { auditUpdateFields: readonly Key[] };

const RETURNS_BEFORE_COLUMNS = Symbol("returnsBeforeColumns");

const hasReturnsBeforeColumns = (value: unknown): boolean =>
  (typeof value === "function" ||
    (typeof value === "object" && value !== null)) &&
  RETURNS_BEFORE_COLUMNS in value;

/** {@link createEntityReader} plus the diff-audited column update. */
export function createEntityCrud<
  TTable extends LiveEntityTable,
  TRow extends object,
  TOut,
  TUpdate extends object,
  E extends AuditableEntity & ShortcodeEntity,
  TRelKey extends string = never,
>(config: EntityCrudConfig<TTable, TRow, TOut, TUpdate, E, TRelKey>) {
  const reader = createEntityReader<TRow, TOut, E, ReaderDb, TRelKey>(config);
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
    hooks?: UpdateHooks<EntityId<E>>,
    saveGallery?: () => Promise<void>,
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
    hooks?: UpdateHooks<EntityId<E>>,
    saveGallery?: () => Promise<void>,
  ): Promise<TOut | TResult> {
    return withTransactionOn(db, async (tx) => {
      // Money entities take the money lock before locking rows.
      await enterKernelWrite(tx, config.entity);
      await config.prepare?.(tx, id, data);
      // Photo positions follow the saved ones, and links change before the
      // row does, so those edits take turns with each other and with a delete.
      const before = await fetchStoredRow(
        tx,
        id,
        config.lock === true ||
          config.relations !== undefined ||
          saveGallery !== undefined,
      );
      if (!before) {
        throw createAppError(
          ENTITY_NOT_FOUND_REASON[config.entity],
          `${ENTITY_LABEL[config.entity]} ${id} not found`,
        );
      }
      await saveGallery?.();
      await hooks?.beforeUpdate?.(tx, id);
      const readRelations = async (): Promise<RelationSnapshot<TRelKey>> =>
        (await config.relations?.read(tx, id, data)) ?? {};
      const relationsBefore = await readRelations();
      await config.relations?.write(tx, id, data);
      const relationsAfter = await readRelations();
      const fieldsPlan = fieldsPlanOf(config.entity);
      const values = stamped(
        config.rules,
        config.toUpdate(data, before),
        before,
      );
      if (config.tree) {
        const tree = hierarchyEntity(config.entity);
        await assertTreeMove(tx, tree, config.tree, id, { ...values });
        if (config.tree.keepInheritedOnDetach)
          Object.assign(
            values,
            await keptOnDetach(tx, tree, id, { ...before }, { ...values }),
          );
      }
      const written = Object.entries(values)
        .filter(([, value]) => value !== undefined)
        .map(([column]) => column);
      // A link-only edit is still an edit to this record.
      const relinked = !isEqual(relationsBefore, relationsAfter);
      const updated =
        written.length || relinked
          ? await updateLiveAndReturn(
              tx,
              config.table,
              relinked ? { ...values, updatedAt: new Date() } : values,
              id,
            )
          : before;
      await config.rules?.check?.(tx, id, values, before);
      if (entityManifest[config.entity].auditable) {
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
          ...storedDateRanges(config.entity, row),
          ...Object.fromEntries(
            Object.entries(row)
              .filter(([key]) => moneyFields.has(key))
              .map(([key, value]) => [
                key,
                value === null ? null : minorToMoney(z.bigint().parse(value)),
              ]),
          ),
        });
        const from = snapshot({ ...before, ...relationsBefore });
        const to = snapshot({ ...before, ...updated, ...relationsAfter });
        const changes = computeChanges<Record<string, unknown>>(from, to, [
          ...new Set<string>([
            ...(config.auditUpdateFields ??
              entityFieldModels[config.entity].audit),
            ...Object.keys(relationsAfter),
          ]),
        ]);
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
          // Suggestions also follow fields that history leaves out.
          computeChanges<Record<string, unknown>>(
            from,
            to,
            fieldsPlan ? [...fieldsPlan.reads] : [],
          ),
        );
      }
      // Re-read on `tx`: the new state is uncommitted, so another pool
      // connection would neither see it nor be free to.
      return readOutput
        ? readOutput(tx, {
            entityId: id,
            beforeColumns: before,
            savedColumns: savedAuthoredColumns(updated, values),
            shortcode: z.object({ shortcode: z.string() }).parse(updated)
              .shortcode,
          })
        : reader.getByID(tx, id);
    });
  }

  function updateWriter<Selector, TInput, Full, V extends TUpdate>(
    prepare: ((
      tx: DrizzleTransaction,
      selector: Selector,
      data: TInput,
    ) => Promise<{ id: EntityId<E>; data: V }>) &
      SavesLinks<V, TRelKey>,
    publish: (output: TOut, entityId: EntityId<E>) => Full,
    hooks?: UpdateHooks<EntityId<E>>,
  ) {
    const writer = defineMutationWriter({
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
          const syncGallery = ordinaryGallerySync(config, prepare, data);
          let detachedImageKeys: string[] | undefined;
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
            hooks,
            syncGallery &&
              (async () => {
                detachedImageKeys = await syncGallery(tx, prepared.id);
              }),
          );
        }),
    });
    Object.defineProperty(writer.read, RETURNS_BEFORE_COLUMNS, {
      value: true,
    });
    return writer;
  }

  return { ...reader, update, updateWriter };
}

/* -------------------------------------------------------------------------- */
/* defineRepository                                                            */
/* -------------------------------------------------------------------------- */

export const mergeInputFor = <S extends ZodSchema>(id: S) =>
  z.object({ keepId: id, mergeIds: z.array(id).min(1) });

/** These merges return a summary and use the normal record reader for the keeper. */
export function mergeWithReadback<Id, Summary, Item, Output>(
  merge: (
    db: Database,
    input: { keepId: Id; mergeIds: Id[] },
    actor: ActorContext,
  ) => Promise<{ mergeSummary: Summary }>,
  read: (db: Database, id: Id) => Promise<Item | null | undefined>,
  output: (keeper: Item, summary: Summary) => Output,
) {
  return async (
    ctx: EntityKernelContext,
    input: { keepId: Id; mergeIds: Id[] },
  ) => {
    const { mergeSummary } = await merge(ctx.db, input, ctx.actorContext);
    const keeper = await read(ctx.db, input.keepId);
    if (!keeper) throw new Error("Merged keeper disappeared");
    return {
      output: output(keeper, mergeSummary),
      entityId: null,
      detachedImageKeys: [],
    };
  };
}

/** What a declared read takes from the kernel context. */
const readerOf = (ctx: EntityKernelContext): ListReader => ({
  actor: ctx.actorContext,
  usdaClient: ctx.usdaClient,
});

/** Bind a field-selecting writer to the kernel context and its actor. */
export const asActor = <TArgs extends unknown[], TResult>(
  read: (
    fields: readonly string[],
    db: Database,
    ...args: [...TArgs, ActorContext]
  ) => TResult,
) => {
  const bound = (
    ctx: EntityKernelContext,
    fields: readonly string[],
    ...args: TArgs
  ) => read(fields, ctx.db, ...args, ctx.actorContext);
  if (hasReturnsBeforeColumns(read)) {
    Object.defineProperty(bound, RETURNS_BEFORE_COLUMNS, { value: true });
  }
  return bound;
};

type SchemasFor<E extends EntitySchemaBindingEntity> =
  EntitySchemaBindingMap[E];
type KernelEntity = keyof typeof generatedEntityKernelContractCases;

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
  /** The entity's declared read: list pages, records, totals and facets. */
  scaffold: EntityListScaffold;
  create?: EntityRepository<E, SchemasFor<E>>["create"];
  update?: EntityRepository<E, SchemasFor<E>>["update"];
  /** `update` for many records at once; see {@link EntityRepository.updateMany}. */
  updateMany?: EntityRepository<E, SchemasFor<E>>["updateMany"];
  updatePolicy?: { recordFields: readonly string[] };
  updateMoneyScopes?: EntityRepository<E, SchemasFor<E>>["updateMoneyScopes"];
  returnsBeforeColumns?: true;
  afterColumnUpdates?: EntityRepository<E, SchemasFor<E>>["afterColumnUpdates"];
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
  // Incoming edges can exist for immutable entities. Only the operation
  // owner enables a policy, including workflow-owned deletes (Cookbook).
  const ownership = entityManifest[entity].lifecycle;
  const lifecycle: EntityLifecycleContract = {
    delete: ownership.delete === null ? {} : declaredPolicy(entity, "delete"),
    ...(ownership.merge ? { merge: declaredPolicy(entity, "merge") } : {}),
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
      // oxlint-disable-next-line cubby/no-arbitrary-dynamic-import -- a static import creates a repository -> removal -> image -> repository cycle.
      await import("~/server/generic/removal/repo/dispositions");
    const result = await deleteByPolicy(ctx.db, {
      entity: removable,
      shortcodes: ids,
      actor: ctx.actorContext,
      ...spec.deleteHooks,
    });
    await spec.afterDelete?.(ctx, result.ids);
    return {
      deletedReferences: deletedWithImages(
        entity,
        // A cascade removes more than was asked for.
        result.shortcodes,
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
    options,
  ) =>
    scaffold.read(ctx.db, {
      filters,
      sorts,
      pagination,
      projection,
      includeCount: options?.includeCount ?? true,
      includeMetrics: options?.includeMetrics ?? true,
      includeTotals: options?.includeTotals ?? false,
      reader: readerOf(ctx),
    });
  const read: EntityRepository<E, SchemasFor<E>>["read"] = (
    ctx,
    ids,
    projection,
  ) =>
    scaffold.get(ctx.db, ids, projection, readerOf(ctx), {
      includeFieldReads: true,
    });
  const repository: EntityRepository<E, SchemasFor<E>> = {
    scaffold,
    updatePolicy: spec.updatePolicy,
    updateMoneyScopes: spec.updateMoneyScopes,
    returnsBeforeColumns:
      spec.returnsBeforeColumns ??
      (hasReturnsBeforeColumns(spec.update) ? true : undefined),
    afterColumnUpdates: spec.afterColumnUpdates,
    listRead,
    read,
    get: async (ctx, id) => {
      const [row] = (await scaffold.get(ctx.db, [id], undefined, readerOf(ctx)))
        .data;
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
  if (declared("create")) repository.create = create;
  if (declared("update")) {
    repository.update = update;
    if (spec.updateMany) repository.updateMany = spec.updateMany;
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
