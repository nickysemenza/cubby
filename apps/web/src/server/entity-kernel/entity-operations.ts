import { isCollectionPatch } from "@cubby/schemas/entity-collection";
import { entityFieldModels } from "@cubby/schemas/entity-fields";
import { isGalleryEntity } from "@cubby/schemas/entity-manifest";
import { entityMutationItem } from "@cubby/schemas/entity-mutation";
import { ENTITY_LABEL } from "@cubby/schemas/identifiers";
import { attachableImageEntity } from "@cubby/schemas/image";
import {
  EMPTY_MUTATION_SIDE_EFFECTS,
  mutationSideEffectsWithWarnings,
} from "@cubby/schemas/mutation-side-effects";
import {
  buildPaginatedResponse,
  DEFAULT_PAGE_SIZE,
  type ListGroupBy,
  type ListResultMembership,
  type PaginationParams,
} from "@cubby/schemas/pagination";
import type { ParseableSchema } from "@cubby/schemas/parseable-schema";
import { getErrorMessage } from "@cubby/schemas/values/error-utils";
import { parseShortcode } from "@cubby/schemas/values/shortcode";
import { uniqBy } from "es-toolkit";
import { z } from "zod";

import { scopedChangeIds } from "~/lib/doorbell";
import { deleteStoredObjects } from "~/server/clients/s3";
import {
  runAfterCommit,
  withTransactionDatabase,
} from "~/server/db/helpers/core";
import {
  isMoneyEntity,
  MoneyScopeStaleError,
  withEntityWrite,
  withMoneyLock,
} from "~/server/db/money-lock";
import { runWithStagedUploads } from "~/server/entity-kernel/plugins";
import {
  canUpdateColumns,
  updateColumns,
} from "~/server/entity-kernel/repo/column-update";
import { withListEntityMedia } from "~/server/entity-kernel/repo/entity-display-image";
import {
  normalizeRecordEmoji,
  repositoryRecordInput,
  writeRecordEmoji,
  recordEmojiBeforeUpdate,
  auditRecordEmoji,
  normalizeSavedRecordEmoji,
} from "~/server/entity-kernel/repo/entity-emoji";
import { isShortcodeEntity } from "~/server/entity-kernel/repo/entity-identity";
import { AppError, createAppError } from "~/server/errors/app-error";
import { findPgError } from "~/server/errors/db-errors";
import { ENTITY_REPOSITORY_READ_SCHEMAS } from "~/server/generated/entity-bindings.gen";
import { recordChange } from "~/server/generic/changes/repo/change";
import { publicFieldEnvelopeRows } from "~/server/generic/derived/repo/public-read";
import { withListGroupBy } from "~/server/generic/list/repo/list";
import {
  withChildCounts,
  withDisplayImages,
  withGroupFolds,
} from "~/server/generic/list/repo/list-read-adapters";
import {
  resolveLiveShortcode,
  resolveLiveShortcodes,
} from "~/server/generic/shortcode/repo/shortcode-resolver";
import { canonicalJson, jsonSnapshot } from "~/server/lib/canonical-json";

import {
  bindEntityKernelContext,
  type EntityBindingSchemas,
  type EntityInternalId,
  type EntityKernelContext,
  type EntityKernelCoreBinding,
} from "./adapter";
import { resolveCollectionPatches } from "./collection-patch";
import {
  type EntityKernelEntity,
  entityBrowserMutationResultSchema,
  entityBulkUpdateResultSchema,
  entityMutationReadResultSchema,
  entityQueryResultSchema,
} from "./contracts";
import { defineEntityGet } from "./detail-read";
import { prepareEditorRevisionCheck } from "./editor-revision";
import { parseListFilters } from "./filter-tokens";
import {
  parseGroupBy,
  parseNesting,
  parseSchema,
  parseSorts,
} from "./list-input";
import { listPageMeta } from "./list-read";
import {
  canCarryReceiptFields,
  readMutationReceiptFields,
  readMutationReceiptFieldsMany,
} from "./repo/mutation-receipt";
import {
  groupIdenticalPatches,
  isUnsettledWriteFailure,
  planUpdateRoute,
  policyRefusalOf,
  type RowOutcome,
  runUpdatePlan,
  writesRecordEmoji,
} from "./update-rows";

type EntityListInput<TFilters = unknown> = {
  filters: TFilters;
  sort?: { orderBy: string; direction: "asc" | "desc" }[];
  pagination?: PaginationParams;
  groupBy?: ListGroupBy[];
  nesting?: unknown;
  foldGroups?: boolean;
  foldGroupLeaderId?: string;
  resultMembership?: ListResultMembership;
  includeCount?: boolean;
  includeTotals?: boolean;
  includeSummaries?: boolean;
};

const DEFAULT_PAGINATION: PaginationParams = {
  pageIndex: 0,
  pageSize: DEFAULT_PAGE_SIZE,
};

const entityListSearchSchema = z
  .object({ searchQuery: z.string().trim().min(1).max(100).optional() })
  .passthrough();

const presentSchema = <S extends ParseableSchema | null>(
  schema: S,
): Extract<S, ParseableSchema> =>
  z
    .custom<Extract<S, ParseableSchema>>(
      (candidate) => candidate !== null && candidate !== undefined,
      "Expected an entity capability schema",
    )
    .parse(schema);

class RepeatedUpdateTargetError extends Error {}

/**
 * Commit authoritative writes and durable refresh capture together.
 */
const writeWithChange = async <
  E extends EntityKernelEntity,
  S extends EntityBindingSchemas,
  TResult extends { output: { id: string } },
>(
  context: EntityKernelContext,
  binding: EntityKernelCoreBinding<E, S>,
  write: (context: EntityKernelContext) => Promise<TResult>,
  alreadyGated = false,
  scopes?: readonly string[],
): Promise<TResult> => {
  // Every declared write, including identity-only entities, uses the transaction-bound context.
  // Everything the adapter reaches through the context must run on the
  // transaction: a service still bound to the request pool would UPDATE a row
  // this transaction holds and wait on it forever. Its Job intents are
  // saved in the same transaction; queue wakes wait for commit.

  const apply = async (transactionDb: EntityKernelContext["db"]) => {
    const result = await write(bindEntityKernelContext(context, transactionDb));
    // Known source intent is unconditional; the transaction key coalesces audit writes.
    await recordChange(transactionDb, {
      kind: "source",
      categories: [binding.entity],
      changes: {
        [binding.entity]: scopedChangeIds(binding.entity, [result.output.id]),
      },
    });
    return result;
  };
  if (alreadyGated) return apply(context.db);
  return withEntityWrite(context.db, binding.entity, apply, scopes);
};

const galleryUploads = z.object({
  pendingImageIds: z.array(z.string()).nullish(),
});

/**
 * A gallery write's client-staged `pendingImageIds` are verified and bound to
 * server-owned keys before its transaction opens, because the bytes live in
 * R2 and no I/O may run under the write's locks. The write hands its
 * transaction-bound database to `adopt` before any repository associates
 * those images; nothing else may turn a staged upload UPLOADED.
 */
const withGalleryUploads = async <T>(
  context: EntityKernelContext,
  entity: EntityKernelEntity,
  data: unknown,
  write: (
    adopt: (transactionDb: EntityKernelContext["db"]) => Promise<void>,
  ) => Promise<T>,
): Promise<T> => {
  const codes = isGalleryEntity(entity)
    ? galleryUploads.safeParse(data).data?.pendingImageIds
    : undefined;
  if (!codes?.length) return write(async () => {});
  return runWithStagedUploads(
    context.db,
    codes,
    { entityKind: attachableImageEntity.parse(entity), folder: entity },
    write,
  );
};

/**
 * An R2 delete has no rollback. When this kernel unit runs inside a caller's
 * transaction (the MCP purchase-agent call), its commit is only a savepoint
 * release, so the delete waits for the outermost commit.
 */
const deleteDetachedObjects = (
  context: EntityKernelContext,
  keys: string[] | undefined,
) => runAfterCommit(context.db, () => deleteStoredObjects(keys ?? []));

type MutationReadDemand<Read extends boolean> = Read extends true
  ? { fields: readonly string[] }
  : { fields?: never };

const mutationReadFields = (entity: EntityKernelEntity, fields: unknown) => {
  const requested = z.array(z.string()).parse(fields);
  const allowed = Object.keys(
    ENTITY_REPOSITORY_READ_SCHEMAS[entity].schema.shape,
  );
  for (const field of requested) {
    if (!allowed.includes(field))
      throw new Error(`Unknown mutation response field: ${field}`);
  }
  return requested;
};

type SavedFields = Readonly<Record<string, unknown>>;

/** The stored values of submitted fields, in the representation a receipt echoes. */
const savedFields = async <E extends EntityKernelEntity>(
  context: EntityKernelContext,
  binding: Pick<
    EntityKernelCoreBinding<E, EntityBindingSchemas>,
    "entity" | "repository"
  >,
  entityId: string,
  submittedFields: readonly string[],
): Promise<SavedFields> =>
  (
    await readMutationReceiptFields(
      context.db,
      binding.entity,
      entityId,
      submittedFields.filter((key) => key !== "id"),
      { scaffold: binding.repository.scaffold },
    )
  ).item;

const sameJson = (left: unknown, right: unknown) =>
  canonicalJson(jsonSnapshot.parse(left)) ===
  canonicalJson(jsonSnapshot.parse(right));

const blank = (value: unknown) =>
  value === null ||
  value === undefined ||
  (typeof value === "string" && !value.trim());

/**
 * Strip omitted/null object keys (and collapse all-null objects to null) so
 * comparing a partial JSON submission against a normalized read projection
 * treats explicit null defaults identically to omitted keys.
 */
const pruneNullObjectFields = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(pruneNullObjectFields);
  if (value && typeof value === "object") {
    const entries = Object.entries(value)
      .map(([k, v]) => [k, pruneNullObjectFields(v)] as const)
      .filter(([, v]) => v !== null && v !== undefined);
    return entries.length ? Object.fromEntries(entries) : null;
  }
  return value;
};

/**
 * Whether a saved value is the one submitted, allowing the normalization a
 * writer applies: trimmed text, blank as null, reference shortcode case,
 * instant formatting, and null-filled optional JSON object keys.
 */
const holdsSubmitted = (
  saved: unknown,
  submitted: unknown,
  reference: boolean,
): boolean => {
  if (blank(saved) && blank(submitted)) return true;
  if (typeof saved === "string" && typeof submitted === "string") {
    const [left, right] = [saved.trim(), submitted.trim()];
    if (reference) return left.toUpperCase() === right.toUpperCase();
    if (left === right) return true;
    return (
      left.includes("T") &&
      right.includes("T") &&
      !Number.isNaN(Date.parse(left)) &&
      Date.parse(left) === Date.parse(right)
    );
  }
  try {
    return sameJson(
      pruneNullObjectFields(saved),
      pruneNullObjectFields(submitted),
    );
  } catch {
    // SILENT: a submission with no JSON form cannot be compared; the write stands.
    return true;
  }
};

/**
 * Submitted fields whose stored value did not become the submitted one: an
 * update left the value it found, or a create stored nothing. A receipt cannot
 * read every field (collections, unstored keys); those count as applied.
 */
const unappliedFields = (
  entity: EntityKernelEntity,
  submitted: Readonly<Record<string, unknown>>,
  before: SavedFields | null,
  after: SavedFields,
) =>
  Object.keys(submitted).filter((key) => {
    if (key === "id" || !Object.hasOwn(after, key)) return false;
    const reference = !!entityFieldModels[entity].fields.find(
      (field) => field.key === key,
    )?.reference;
    if (holdsSubmitted(after[key], submitted[key], reference)) return false;
    return before
      ? Object.hasOwn(before, key) && sameJson(before[key], after[key])
      : blank(pruneNullObjectFields(after[key]));
  });

/** Every submitted field the write did not apply is named, never echoed as applied. */
const appliedMutation = (
  entity: EntityKernelEntity,
  submittedFields: readonly string[],
  unapplied: readonly string[],
  warnings: readonly string[] | undefined,
) => ({
  appliedFields: submittedFields.filter((key) => !unapplied.includes(key)),
  sideEffects: mutationSideEffectsWithWarnings([
    ...(warnings ?? []),
    ...(unapplied.length
      ? [
          `${ENTITY_LABEL[entity]} ${unapplied.join(", ")} did not change to the submitted ${unapplied.length === 1 ? "value" : "values"}.`,
        ]
      : []),
  ]),
});

const buildUpdateOperation =
  <
    const E extends EntityKernelEntity,
    const S extends EntityBindingSchemas,
    const Read extends boolean,
  >(
    binding: EntityKernelCoreBinding<E, S>,
    readMode: Read,
    alreadyGated = false,
  ) =>
  async (
    context: EntityKernelContext,
    input: {
      id: string;
      data: unknown;
      expectedRevision?: string | undefined;
    } & MutationReadDemand<Read>,
  ) => {
    const schema = binding.schemas.updateInput;
    const responseFields = readMode
      ? mutationReadFields(binding.entity, input.fields)
      : undefined;
    const run = binding.repository.update;
    if (!schema || !run)
      throw createAppError(
        "CONSTRAINT_VIOLATION",
        `${ENTITY_LABEL[binding.entity]} does not support update`,
      );
    const submitted = z.record(z.string(), z.unknown()).parse(input.data);
    const submittedFields = Object.keys(submitted);
    const id = parseSchema<S["id"], string>(binding.schemas.id, input.id);
    const idString = z.string().parse(id);
    const checkRevision = await prepareEditorRevisionCheck(
      binding.entity,
      idString,
      input.expectedRevision,
      submitted,
    );
    const updateSchema = presentSchema<S["updateInput"]>(schema);
    const validatedData = parseSchema(
      updateSchema,
      await normalizeSavedRecordEmoji(
        context.db,
        binding.entity,
        input.id,
        input.data,
      ),
    );
    const authoredInput = repositoryRecordInput(binding.entity, validatedData);
    const repositoryData = parseSchema(updateSchema, authoredInput);
    const validatedRecord = record.safeParse(validatedData).data;
    const repositoryPatch = record.safeParse(repositoryData).data;
    const hasCollectionPatches =
      validatedRecord !== undefined &&
      Object.values(validatedRecord).some((value) => isCollectionPatch(value));
    const requestedFields = submittedFields.filter((key) => key !== "id");
    // Single-record scalar column edits on entities with a declared `updatePolicy`
    // share the audited `updateColumns` + `afterColumnUpdates` path used by bulk
    // and batch updates, avoiding redundant pre-reads and full-record hydration.
    if (
      binding.repository.updatePolicy &&
      !hasCollectionPatches &&
      !context.productIngredientLinkOnly &&
      validatedRecord !== undefined &&
      !writesRecordEmoji(binding.entity, validatedRecord) &&
      !galleryEditKeys.some((key) => submitted[key] !== undefined) &&
      repositoryPatch !== undefined &&
      Object.values(repositoryPatch).some((value) => value !== undefined) &&
      requestedFields.every((key) => Object.hasOwn(repositoryPatch, key)) &&
      planUpdateRoute({
        entity: binding.entity,
        patches: [repositoryPatch],
        updatePolicy: binding.repository.updatePolicy,
        updateMany: false,
      }) === "columns"
    ) {
      const runColumnUpdate = async (
        transactionDb: EntityKernelContext["db"],
      ) => {
        await checkRevision?.(transactionDb);
        const writeContext = bindEntityKernelContext(context, transactionDb);
        if (
          !canUpdateColumns(
            binding.entity,
            repositoryPatch,
            binding.repository.updatePolicy,
          )
        ) {
          throw new Error(`${binding.entity} patch is not column-patchable`);
        }
        const { updatedIds, updatedShortcodes, changedFields, beforeById } =
          await updateColumns(
            writeContext,
            binding.entity,
            [idString],
            repositoryPatch,
          );
        const entityId = updatedIds[0]!;
        const shortcode = updatedShortcodes[0]!;
        await binding.repository.afterColumnUpdates?.(writeContext, [
          {
            id: entityId,
            patch: repositoryPatch,
            changedFields: changedFields.get(entityId) ?? [],
            before: beforeById.get(entityId),
          },
        ]);
        const savedColumns = Object.fromEntries(
          Object.entries(repositoryPatch).filter(
            ([, value]) => value !== undefined,
          ),
        );
        const afterReceipt = await readMutationReceiptFields(
          writeContext.db,
          binding.entity,
          entityId,
          requestedFields,
          {
            scaffold: binding.repository.scaffold,
            saved: { id: shortcode, columns: savedColumns },
          },
        );
        const output = responseFields
          ? {
              id: afterReceipt.item.id,
              ...Object.fromEntries(
                Object.entries(afterReceipt.item).filter(
                  ([key]) => key !== "id" && responseFields.includes(key),
                ),
              ),
            }
          : afterReceipt.item;
        return { output };
      };
      try {
        const fastUpdated = alreadyGated
          ? await runColumnUpdate(context.db)
          : await withEntityWrite(context.db, binding.entity, runColumnUpdate);
        const item = entityMutationItem.parse(fastUpdated.output);
        return {
          action: "update" as const,
          entity: binding.entity,
          item,
          ...appliedMutation(binding.entity, submittedFields, [], undefined),
        };
      } catch (error) {
        // Unique-constraint conflicts fall back to the domain writer so
        // entity-specific conflict translation (e.g. PRODUCT_ALREADY_EXISTS)
        // stays identical on error paths.
        if (findPgError(error)?.code !== "23505") throw error;
      }
    }
    let preflightId: EntityInternalId<E> | null = null;
    let moneyScopes: readonly string[] | undefined;
    if (
      !alreadyGated &&
      isMoneyEntity(binding.entity) &&
      binding.repository.updateMoneyScopes &&
      (!validatedRecord ||
        !writesRecordEmoji(binding.entity, validatedRecord)) &&
      !hasCollectionPatches
    ) {
      preflightId = await resolveLiveShortcode(
        context.db,
        idString,
        binding.entity,
      );
      if (preflightId) {
        moneyScopes = await binding.repository.updateMoneyScopes(
          preflightId,
          repositoryData,
          context.db,
        );
      }
    }
    const canDeferBefore =
      requestedFields.length === 0 ||
      (Boolean(binding.repository.returnsBeforeColumns) &&
        canCarryReceiptFields(binding.entity, submittedFields));
    const updated = await withGalleryUploads(
      context,
      binding.entity,
      repositoryData,
      async (adoptStagedUploads) => {
        let scopes = moneyScopes;
        for (let attempt = 0; ; attempt++) {
          try {
            return await writeWithChange(
              context,
              binding,
              async (writeContext) => {
                await checkRevision?.(writeContext.db);
                await adoptStagedUploads(writeContext.db);
                const existingId = canDeferBefore
                  ? null
                  : await resolveLiveShortcode(
                      writeContext.db,
                      idString,
                      binding.entity,
                    );
                const before = existingId
                  ? await savedFields(
                      writeContext,
                      binding,
                      existingId,
                      submittedFields,
                    )
                  : null;
                const patches = await resolveCollectionPatches(
                  writeContext,
                  binding,
                  id,
                  validatedData,
                );
                const result = await run(
                  writeContext,
                  ["id"],
                  id,
                  patches.size
                    ? parseSchema(updateSchema, {
                        ...authoredInput,
                        ...Object.fromEntries(patches),
                      })
                    : repositoryData,
                );
                // Read the surviving row's emoji after `run` (which strips the
                // emoji field from repositoryData) so folded/redirected updates
                // compare against `result.entityId` rather than the input row.
                const previousEmoji = await recordEmojiBeforeUpdate(
                  writeContext.db,
                  binding.entity,
                  result.output.id,
                  validatedData,
                );
                const writtenEmoji = await writeRecordEmoji(
                  writeContext.db,
                  writeContext.actorContext,
                  binding.entity,
                  result.entityId,
                  validatedData,
                  previousEmoji ?? null,
                );
                await auditRecordEmoji(
                  writeContext.db,
                  writeContext.actorContext,
                  binding.entity,
                  result.entityId,
                  previousEmoji,
                  writtenEmoji,
                );
                const requestedFields = submittedFields.filter(
                  (key) => key !== "id",
                );
                const afterReceipt = await readMutationReceiptFields(
                  writeContext.db,
                  binding.entity,
                  result.entityId,
                  requestedFields,
                  {
                    scaffold: binding.repository.scaffold,
                    saved: {
                      id: result.output.id,
                      columns: result.savedColumns,
                    },
                  },
                );
                const resolvedBefore =
                  before ??
                  (canDeferBefore && result.beforeColumns
                    ? (
                        await readMutationReceiptFields(
                          writeContext.db,
                          binding.entity,
                          result.entityId,
                          requestedFields,
                          {
                            scaffold: binding.repository.scaffold,
                            saved: {
                              id: result.output.id,
                              columns: result.beforeColumns,
                            },
                          },
                        )
                      ).item
                    : null);
                // Read back, never echo: a writer can accept an edit it did not apply.
                const unapplied = resolvedBefore
                  ? unappliedFields(
                      binding.entity,
                      submitted,
                      resolvedBefore,
                      afterReceipt.item,
                    )
                  : [];
                const output = responseFields
                  ? {
                      id: afterReceipt.item.id,
                      ...Object.fromEntries(
                        Object.entries(afterReceipt.item).filter(
                          ([key]) =>
                            key !== "id" && responseFields.includes(key),
                        ),
                      ),
                    }
                  : afterReceipt.item;
                return {
                  ...result,
                  unapplied,
                  output,
                };
              },
              alreadyGated,
              scopes,
            );
          } catch (error) {
            if (
              !(error instanceof MoneyScopeStaleError) ||
              alreadyGated ||
              !scopes?.length ||
              attempt >= 2
            ) {
              throw error;
            }
            scopes =
              attempt === 0 &&
              preflightId &&
              binding.repository.updateMoneyScopes
                ? await binding.repository.updateMoneyScopes(
                    preflightId,
                    repositoryData,
                    context.db,
                  )
                : undefined;
          }
        }
      },
    );
    await deleteDetachedObjects(context, updated.detachedImageKeys);
    const item = entityMutationItem.parse(updated.output);
    return {
      action: "update" as const,
      entity: binding.entity,
      item,
      ...appliedMutation(
        binding.entity,
        submittedFields,
        updated.unapplied,
        updated.warnings,
      ),
    };
  };

const record = z.record(z.string(), z.unknown());
const galleryEditKeys = [
  "pendingImageIds",
  "removeImageIds",
  "imageOrder",
] as const;

/** Money writers confirmed to wrap their own update in a savepoint (`withTransaction`). */
const OWN_ROW_SAVEPOINT_ENTITIES = new Set([
  "financialTransaction",
  "expense",
  "shipment",
]);

/**
 * Savepoints inside one update-many transaction. A set attempt always owns
 * one, so a refusal rolls the whole set back before it replays. Writers that
 * already open their own savepoint skip a duplicate savepoint; every other
 * record owns one here so a refusal never leaves partial writes committed.
 */
const updateScopes = (entity: string, db: EntityKernelContext["db"]) => ({
  setScope: <R>(run: (db: EntityKernelContext["db"]) => Promise<R>) =>
    withTransactionDatabase(db, run),
  rowScope: <R>(run: (db: EntityKernelContext["db"]) => Promise<R>) =>
    OWN_ROW_SAVEPOINT_ENTITIES.has(entity)
      ? run(db)
      : withTransactionDatabase(db, run),
});

/** A record a set-based update wrote, as a single update's receipt names it. */
type UpdateManyWrite = {
  entityId: string;
  shortcode: string;
  warnings?: readonly string[];
  detachedImageKeys?: string[];
};

export type UpdateManyOutcome =
  | {
      ok: true;
      result:
        | z.infer<typeof entityMutationReadResultSchema>
        | z.infer<typeof entityBrowserMutationResultSchema>;
    }
  | { ok: false; error: unknown };

const canonicalCode = (code: string) => parseShortcode(code)?.shortcode ?? code;

const buildEntityOperations = <
  const E extends EntityKernelEntity,
  const S extends EntityBindingSchemas,
  const Read extends boolean,
>(
  binding: EntityKernelCoreBinding<E, S>,
  readMode: Read,
) => {
  const update = buildUpdateOperation(binding, readMode);
  // A bulk record whose emoji the kernel persists runs the whole update path.
  const updateRow = buildUpdateOperation(binding, false, true);

  /**
   * A record's patch as its repository writer takes it: collection patches
   * resolved against the record's current value, then the update contract.
   * A patch carrying the record emoji stays with the kernel's update path.
   */
  const repositoryUpdateInput = async (
    context: EntityKernelContext,
    id: string,
    patch: Readonly<Record<string, unknown>>,
    bulk: boolean,
  ) => {
    const updateSchema = presentSchema<S["updateInput"]>(
      binding.schemas.updateInput,
    );
    const parsedId = parseSchema<S["id"], string>(binding.schemas.id, id);
    const patches = await resolveCollectionPatches(
      context,
      binding,
      parsedId,
      patch,
      { bulk },
    );
    const merged = patches.size
      ? { ...patch, ...Object.fromEntries(patches) }
      : { ...patch };
    if (writesRecordEmoji(binding.entity, merged))
      return { kernelOwned: true as const, id: parsedId, patch: merged };
    return {
      kernelOwned: false as const,
      id: parsedId,
      patch: merged,
      data: parseSchema(
        updateSchema,
        repositoryRecordInput(
          binding.entity,
          parseSchema(
            updateSchema,
            normalizeRecordEmoji(binding.entity, merged),
          ),
        ),
      ),
    };
  };
  type RepositoryUpdate = Extract<
    Awaited<ReturnType<typeof repositoryUpdateInput>>,
    { kernelOwned: false }
  >;
  const repositoryUpdate = () => {
    const run = binding.repository.update;
    if (!run)
      throw createAppError(
        "CONSTRAINT_VIOLATION",
        `${ENTITY_LABEL[binding.entity]} does not support update`,
      );
    return run;
  };
  /** One record through the repository's normal update. */
  const writeOne = async (
    context: EntityKernelContext,
    prepared: RepositoryUpdate,
  ): Promise<UpdateManyWrite> => {
    const result = await repositoryUpdate()(
      context,
      ["id"],
      prepared.id,
      prepared.data,
    );
    return {
      entityId: result.entityId,
      shortcode: z.string().parse(result.output.id),
      warnings: result.warnings,
      detachedImageKeys: result.detachedImageKeys,
    };
  };
  /** Many records through the repository's set-based update. */
  const writeMany = async (
    context: EntityKernelContext,
    prepared: readonly Awaited<ReturnType<typeof repositoryUpdateInput>>[],
  ): Promise<UpdateManyWrite[]> => {
    const run = binding.repository.updateMany;
    if (!run) throw new Error(`${binding.entity} has no set-based update`);
    const updates = prepared.map((row) => {
      if (row.kernelOwned)
        throw new Error("A kernel-owned field cannot join a set-based update");
      return { id: row.id, data: row.data };
    });
    return (await run(context, updates)).map((result) => ({
      entityId: result.entityId,
      shortcode: result.shortcode,
      warnings: result.warnings,
      detachedImageKeys: result.detachedImageKeys,
    }));
  };
  /** Batch identical patches once when the target records are distinct. */
  const writeColumnGroups = async (
    context: EntityKernelContext,
    rows: readonly { id: string; patch: Readonly<Record<string, unknown>> }[],
  ): Promise<UpdateManyWrite[]> => {
    const results: UpdateManyWrite[] = [];
    const edits = [];
    // Grouping can move a later patch ahead of another patch for the same
    // record. Keep each write in input order when a target repeats.
    const groups =
      new Set(rows.map((row) => canonicalCode(row.id))).size === rows.length
        ? groupIdenticalPatches(rows.map((row) => row.patch))
        : rows.map((_row, index) => [index]);
    for (const group of groups) {
      const patch = rows[group[0]!]!.patch;
      if (
        !canUpdateColumns(
          binding.entity,
          patch,
          binding.repository.updatePolicy,
        )
      )
        throw new Error(`${binding.entity} patch is not column-patchable`);
      const { updatedIds, updatedShortcodes, changedFields, beforeById } =
        await updateColumns(
          context,
          binding.entity,
          group.map((index) => rows[index]!.id),
          patch,
        );
      if (binding.repository.afterColumnUpdates)
        for (const id of updatedIds)
          edits.push({
            id,
            patch,
            changedFields: changedFields.get(id) ?? [],
            before: beforeById.get(id),
          });
      const written = new Map(
        updatedShortcodes.map((shortcode, index) => [
          canonicalCode(shortcode),
          { entityId: updatedIds[index]!, shortcode },
        ]),
      );
      for (const index of group) {
        const saved = written.get(canonicalCode(rows[index]!.id));
        if (!saved)
          throw new Error(
            `Column update did not report ${binding.entity} ${rows[index]!.id}`,
          );
        results[index] = saved;
      }
    }
    await binding.repository.afterColumnUpdates?.(context, edits);
    return results;
  };
  return {
    get: defineEntityGet(binding),
    list: async (context: EntityKernelContext, input: EntityListInput) => {
      const { ids, filters } = await parseListFilters<S["id"], S["filters"]>(
        context,
        binding.schemas,
        input.filters,
      );
      const searchQuery = entityListSearchSchema.parse(filters).searchQuery;
      const pagination = input.pagination ?? DEFAULT_PAGINATION;
      const sorts = parseSorts(binding, input.sort, Boolean(searchQuery));
      const groupBy = parseGroupBy(binding, input.groupBy);
      const nesting = parseNesting(binding, input.nesting);
      const rawPage = await binding.repository.listRead(
        context,
        withListGroupBy(
          Object.assign({}, filters, ids === undefined ? {} : { ids }, {
            nesting,
            ...(input.foldGroups === true ? { foldGroups: true } : {}),
            ...(input.foldGroupLeaderId !== undefined
              ? { foldGroupLeaderId: input.foldGroupLeaderId }
              : {}),
            resultMembership: input.resultMembership,
          }),
          groupBy,
        ),
        sorts,
        pagination,
        undefined,
        {
          includeCount: input.includeCount,
          includeMetrics: input.includeSummaries,
          includeTotals: input.includeTotals,
        },
      );
      const page = {
        ...rawPage,
        data: withGroupFolds(
          withDisplayImages(
            withChildCounts(
              rawPage.data.map((row) =>
                binding.schemas.repositoryList.parse(row),
              ),
              rawPage.data,
            ),
            rawPage.data,
          ),
          rawPage.data,
        ),
      };
      const mediaPage = {
        ...page,
        data: await withListEntityMedia(context.db, binding.entity, page.data),
      };
      const enveloped = await publicFieldEnvelopeRows({
        db: context.db,
        entity: binding.entity,
        schema: binding.schemas.list,
        rows: mediaPage.data,
        contexts: mediaPage.fieldReads,
      });
      return entityQueryResultSchema.parse({
        action: "list",
        entity: binding.entity,
        ...buildPaginatedResponse(
          pagination,
          withGroupFolds(
            withChildCounts(enveloped, mediaPage.data),
            mediaPage.data,
          ),
          mediaPage.count,
          listPageMeta(binding.entity, mediaPage),
        ),
      });
    },
    create: async (
      context: EntityKernelContext,
      input: {
        data: unknown;
      } & MutationReadDemand<Read>,
    ) => {
      const schema = binding.schemas.createInput;
      const responseFields = readMode
        ? mutationReadFields(binding.entity, input.fields)
        : undefined;
      const run = binding.repository.create;
      if (!schema || !run)
        throw createAppError(
          "CONSTRAINT_VIOLATION",
          `${ENTITY_LABEL[binding.entity]} does not support create`,
        );
      const submitted = z.record(z.string(), z.unknown()).parse(input.data);
      const submittedFields = Object.keys(submitted);
      const createSchema = presentSchema<S["createInput"]>(schema);
      const validatedData = parseSchema(
        createSchema,
        normalizeRecordEmoji(binding.entity, input.data),
      );
      const repositoryData = parseSchema(
        createSchema,
        repositoryRecordInput(binding.entity, validatedData),
      );
      const created = await withGalleryUploads(
        context,
        binding.entity,
        repositoryData,
        (adoptStagedUploads) =>
          writeWithChange(context, binding, async (writeContext) => {
            await adoptStagedUploads(writeContext.db);
            const result = await run(writeContext, ["id"], repositoryData);
            await writeRecordEmoji(
              writeContext.db,
              writeContext.actorContext,
              binding.entity,
              result.entityId,
              validatedData,
            );
            const requestedFields = submittedFields.filter(
              (key) => key !== "id",
            );
            const afterReceipt = await readMutationReceiptFields(
              writeContext.db,
              binding.entity,
              result.entityId,
              requestedFields,
              {
                scaffold: binding.repository.scaffold,
                saved: {
                  id: result.output.id,
                  columns: result.savedColumns,
                },
              },
            );
            const output = responseFields
              ? {
                  id: afterReceipt.item.id,
                  ...Object.fromEntries(
                    Object.entries(afterReceipt.item).filter(
                      ([key]) => key !== "id" && responseFields.includes(key),
                    ),
                  ),
                }
              : afterReceipt.item;
            return {
              ...result,
              unapplied: unappliedFields(
                binding.entity,
                submitted,
                null,
                afterReceipt.item,
              ),
              output,
            };
          }),
      );
      await deleteDetachedObjects(context, created.detachedImageKeys);
      const item = entityMutationItem.parse(created.output);
      return {
        action: "create" as const,
        entity: binding.entity,
        item,
        ...appliedMutation(
          binding.entity,
          submittedFields,
          created.unapplied,
          created.warnings,
        ),
      };
    },
    update,
    delete: async (context: EntityKernelContext, input: string[]) => {
      const run = binding.repository.delete;
      if (!run)
        throw createAppError(
          "CONSTRAINT_VIOLATION",
          `${ENTITY_LABEL[binding.entity]} does not support delete`,
        );
      const ids = input.map((id) =>
        parseSchema<S["id"], string>(binding.schemas.id, id),
      );
      const deleted = await run(context, ids);
      if (!deleted.affectedEdges)
        throw new Error(
          `${binding.entity} delete returned without affected-edge counts`,
        );
      await deleteDetachedObjects(context, deleted.detachedImageKeys);
      return entityBrowserMutationResultSchema.parse({
        action: "delete",
        entity: binding.entity,
        deletedReferences: deleted.deletedReferences,
        affectedEdges: deleted.affectedEdges,
        sideEffects: EMPTY_MUTATION_SIDE_EFFECTS,
      });
    },
    bulkUpdate: async (
      context: EntityKernelContext,
      input: { ids: string[]; data: unknown },
    ) => {
      const schema = binding.schemas.bulkUpdateInput;
      if (!schema || !binding.repository.update)
        throw createAppError(
          "CONSTRAINT_VIOLATION",
          `${ENTITY_LABEL[binding.entity]} does not support bulk update`,
        );
      const validatedData = parseSchema(
        presentSchema<S["bulkUpdateInput"]>(schema),
        input.data,
      );
      const patch = record.parse(validatedData);
      if (!Object.values(patch).some((value) => value !== undefined))
        throw createAppError(
          "CONSTRAINT_VIOLATION",
          "A bulk patch must supply at least one field.",
        );
      const route = planUpdateRoute({
        entity: binding.entity,
        patches: [patch],
        updatePolicy: binding.repository.updatePolicy,
        updateMany: !!binding.repository.updateMany,
      });
      let offending: string | undefined;
      let updated: {
        updatedReferences: { entity: E; id: string }[];
        skipped: { entity: E; id: string; message: string }[];
        detachedImageKeys: string[];
      };
      try {
        const runBulk = async (db: EntityKernelContext["db"]) => {
          const writeContext = bindEntityKernelContext(context, db);
          const updatedReferences: { entity: E; id: string }[] = [];
          const skipped: { entity: E; id: string; message: string }[] = [];
          const detachedImageKeys: string[] = [];
          if (route === "columns") {
            await writeColumnGroups(
              writeContext,
              input.ids.map((id) => ({ id, patch })),
            );
            updatedReferences.push(
              ...input.ids.map((id) => ({
                entity: binding.entity,
                id,
              })),
            );
          } else {
            // A refused record is skipped; any other failure aborts the bulk.
            const outcomes = await runUpdatePlan<
              string,
              { detachedImageKeys?: string[] },
              EntityKernelContext["db"]
            >({
              rows: input.ids,
              route,
              ...updateScopes(binding.entity, db),
              writeSet: async (setDb, ids) => {
                const setContext = bindEntityKernelContext(context, setDb);
                const updates = [];
                for (const id of ids) {
                  offending = id;
                  updates.push(
                    await repositoryUpdateInput(setContext, id, patch, true),
                  );
                }
                offending = undefined;
                // Two spellings of one id carry the same patch; write it once.
                const distinct = uniqBy(updates, (update) => update.id);
                const results = await writeMany(setContext, distinct);
                if (distinct.length === updates.length) return results;
                const byId = new Map(
                  distinct.map((update, index) => [update.id, results[index]!]),
                );
                return updates.map((update) => byId.get(update.id)!);
              },
              writeRow: async (rowDb, id) => {
                offending = id;
                const rowContext = bindEntityKernelContext(context, rowDb);
                const prepared = await repositoryUpdateInput(
                  rowContext,
                  id,
                  patch,
                  true,
                );
                if (!prepared.kernelOwned)
                  return writeOne(rowContext, prepared);
                // The kernel persists the record emoji around the writer.
                await updateRow(rowContext, { id, data: prepared.patch });
                return {};
              },
              replay: (error) => policyRefusalOf(error) !== null,
              isolate: (error) => policyRefusalOf(error) !== null,
            });
            for (const [index, outcome] of outcomes.entries()) {
              const id = input.ids[index]!;
              if (outcome.ok) {
                updatedReferences.push({ entity: binding.entity, id });
                detachedImageKeys.push(
                  ...(outcome.value.detachedImageKeys ?? []),
                );
              } else
                skipped.push({
                  entity: binding.entity,
                  id,
                  message:
                    policyRefusalOf(outcome.error)?.message ??
                    getErrorMessage(outcome.error),
                });
            }
          }
          if (updatedReferences.length)
            await recordChange(db, {
              kind: "source",
              categories: [binding.entity],
            });
          return { updatedReferences, skipped, detachedImageKeys };
        };
        // Row-by-row bulk updates on Product acquire per-product money scopes
        // inside savepoints; hold exclusive cubby:money up front so rows join
        // it cleanly instead of acquiring scopes in arbitrary order.
        updated =
          binding.entity === "product" && route === "rows"
            ? await withMoneyLock(context.db, runBulk)
            : await withEntityWrite(context.db, binding.entity, runBulk);
      } catch (error) {
        const pg = findPgError(error);
        const message = `Bulk ${binding.entity} update failed${offending ? ` at row ${offending}` : ""}; ${input.ids.length} selected rows. ${pg ? `SQLSTATE ${pg.code}: ${pg.message ?? ""} ${pg.detail ?? ""}. ` : ""}${getErrorMessage(error)}`;
        if (error instanceof AppError)
          throw new AppError({
            code: error.code,
            reason: error.reason,
            blockers: error.blockers,
            blockersIncomplete: error.blockersIncomplete,
            message,
            cause: error,
          });
        throw new Error(message, { cause: error });
      }
      await deleteDetachedObjects(context, updated.detachedImageKeys);
      return entityBulkUpdateResultSchema.parse({
        action: "bulkUpdate",
        entity: binding.entity,
        updatedReferences: updated.updatedReferences,
        skipped: updated.skipped,
        sideEffects: EMPTY_MUTATION_SIDE_EFFECTS,
      });
    },
    /**
     * Independent single-record updates of this entity as one set-based
     * write: one transaction, one set of locks, and batched identity and
     * receipt reads. Each record keeps its own outcome and the result a
     * single `update` (or `updateRead(["id"])` for `reference`) would publish.
     * Returns `null` when this set cannot run as one unit; the caller then
     * runs each update on its own.
     */
    updateMany: async (
      context: EntityKernelContext,
      input: {
        items: readonly { id: string; data: unknown }[];
        detail: "reference" | "full";
      },
    ): Promise<UpdateManyOutcome[] | null> => {
      const schema = binding.schemas.updateInput;
      if (!schema || !binding.repository.update) return null;
      const updateSchema = presentSchema<S["updateInput"]>(schema);
      const prepared: (
        | {
            ok: true;
            id: string;
            submitted: Readonly<Record<string, unknown>>;
            patch: Readonly<Record<string, unknown>>;
          }
        | { ok: false; error: unknown }
      )[] = [];
      for (const item of input.items) {
        const parsed = record.safeParse(item.data);
        if (!parsed.success) {
          prepared.push({ ok: false, error: parsed.error });
          continue;
        }
        const submitted = parsed.data;
        // The kernel's own identity writes and staged uploads stay per record.
        if (
          writesRecordEmoji(binding.entity, submitted) ||
          galleryEditKeys.some((key) => submitted[key] !== undefined)
        )
          return null;
        try {
          const id = z
            .string()
            .parse(parseSchema<S["id"], string>(binding.schemas.id, item.id));
          prepared.push({
            ok: true,
            id,
            submitted,
            patch: record.parse(
              parseSchema(
                updateSchema,
                repositoryRecordInput(
                  binding.entity,
                  parseSchema(
                    updateSchema,
                    normalizeRecordEmoji(binding.entity, submitted),
                  ),
                ),
              ),
            ),
          });
        } catch (error) {
          prepared.push({ ok: false, error });
        }
      }
      const rows = prepared.flatMap((row) => (row.ok ? [row] : []));
      const route = planUpdateRoute({
        entity: binding.entity,
        patches: rows.map((row) => row.patch),
        updatePolicy: binding.repository.updatePolicy,
        updateMany: !!binding.repository.updateMany,
      });
      const money = isMoneyEntity(binding.entity);
      // Ordinary records already update concurrently one by one.
      if (!rows.length || (route === "rows" && !money)) return null;
      const full = input.detail === "full";
      // Direct column updates write every validated scalar column in SQL, so
      // reference mode cannot silently leave a column unapplied. Full receipts
      // and non-column writers read batched before/after receipts to preserve
      // unapplied-field parity with single updateRead(["id"]).
      const needsReceipts = full || route !== "columns";
      // Batched before/after receipts are keyed by entityId; repeated targets
      // fall back to sequential updates so each command owns its own snapshot.
      if (
        needsReceipts &&
        new Set(rows.map((row) => canonicalCode(row.id))).size !== rows.length
      )
        return null;
      const fieldsOf = (row: (typeof rows)[number]) =>
        Object.keys(row.submitted).filter((key) => key !== "id");
      let written: {
        outcomes: RowOutcome<UpdateManyWrite>[];
        before: Map<string, SavedFields>;
        after: Map<string, SavedFields>;
      };
      try {
        written = await withEntityWrite(
          context.db,
          binding.entity,
          async (db) => {
            const live =
              needsReceipts && isShortcodeEntity(binding.entity)
                ? await resolveLiveShortcodes(
                    db,
                    rows.map((row) => row.id),
                    binding.entity,
                  )
                : new Map<string, string>();
            const receiptsFor = (
              entries: readonly {
                entityId: string | undefined;
                fields: readonly string[];
              }[],
            ) =>
              readMutationReceiptFieldsMany(
                db,
                binding.entity,
                entries.flatMap(({ entityId, fields }) =>
                  entityId ? [{ entityId, fields }] : [],
                ),
                { scaffold: binding.repository.scaffold },
              );
            const before = needsReceipts
              ? await receiptsFor(
                  rows.map((row) => ({
                    entityId: live.get(row.id),
                    fields: fieldsOf(row),
                  })),
                )
              : new Map<string, SavedFields>();
            const outcomes = await runUpdatePlan({
              rows,
              route,
              ...updateScopes(binding.entity, db),
              writeSet: async (setDb, set) => {
                const setContext = bindEntityKernelContext(context, setDb);
                if (route === "columns")
                  return writeColumnGroups(
                    setContext,
                    set.map((row) => ({ id: row.id, patch: row.patch })),
                  );
                const updates = [];
                for (const row of set)
                  updates.push(
                    await repositoryUpdateInput(
                      setContext,
                      row.id,
                      row.patch,
                      false,
                    ),
                  );
                return writeMany(setContext, updates);
              },
              writeRow: async (rowDb, row) => {
                const rowContext = bindEntityKernelContext(context, rowDb);
                const prepared = await repositoryUpdateInput(
                  rowContext,
                  row.id,
                  row.patch,
                  false,
                );
                if (prepared.kernelOwned)
                  throw new Error("The record emoji stays with update");
                return writeOne(rowContext, prepared);
              },
              // Product row writers take per-product shared money scopes inside
              // savepoints; if a product set write refuses, return null from
              // updateMany so each item replays in its own transaction.
              replay: (error) =>
                money
                  ? policyRefusalOf(error) !== null
                  : !isUnsettledWriteFailure(error) &&
                    binding.entity !== "product",
              // Every row owns its savepoint; money refusals isolate here while
              // unexpected money failures fall back to per-item transactions.
              isolate: (error) =>
                money
                  ? policyRefusalOf(error) !== null
                  : !isUnsettledWriteFailure(error),
            });
            const saved = outcomes.flatMap((outcome) =>
              outcome.ok ? [outcome.value] : [],
            );
            // Redirected aliases can converge onto one live entityId even when
            // input shortcodes looked distinct; roll back and replay per item.
            if (
              needsReceipts &&
              new Set(saved.map((value) => value.entityId)).size !==
                saved.length
            )
              throw new RepeatedUpdateTargetError();
            if (saved.length)
              await recordChange(db, {
                kind: "source",
                categories: [binding.entity],
                changes: {
                  [binding.entity]: scopedChangeIds(
                    binding.entity,
                    saved.map((value) => value.shortcode),
                  ),
                },
              });
            const after = needsReceipts
              ? await receiptsFor(
                  outcomes.flatMap((outcome, index) =>
                    outcome.ok
                      ? [
                          {
                            entityId: outcome.value.entityId,
                            fields: fieldsOf(rows[index]!),
                          },
                        ]
                      : [],
                  ),
                )
              : new Map<string, SavedFields>();
            return { outcomes, before, after };
          },
        );
      } catch (error) {
        // Nothing committed: each update replays on its own and reports its
        // own failure, unless the outcome itself is unknown.
        if (error instanceof RepeatedUpdateTargetError) return null;
        if (isUnsettledWriteFailure(error)) throw error;
        return null;
      }
      await deleteDetachedObjects(
        context,
        written.outcomes.flatMap((outcome) =>
          outcome.ok ? (outcome.value.detachedImageKeys ?? []) : [],
        ),
      );
      let next = 0;
      return prepared.map((row): UpdateManyOutcome => {
        if (!row.ok) return row;
        const outcome = written.outcomes[next++]!;
        if (!outcome.ok) return outcome;
        const { entityId, shortcode, warnings } = outcome.value;
        const submittedFields = Object.keys(row.submitted);
        try {
          const after = needsReceipts ? written.after.get(entityId) : undefined;
          if (needsReceipts && !after)
            throw new Error(
              `Saved ${binding.entity} is no longer live: ${entityId}`,
            );
          const before = needsReceipts
            ? written.before.get(entityId)
            : undefined;
          const unapplied =
            before && after
              ? unappliedFields(binding.entity, row.submitted, before, after)
              : [];
          if (!full)
            return {
              ok: true,
              result: entityMutationReadResultSchema.parse({
                action: "update",
                entity: binding.entity,
                item: { id: shortcode },
                ...appliedMutation(
                  binding.entity,
                  submittedFields,
                  unapplied,
                  warnings,
                ),
              }),
            };
          return {
            ok: true,
            result: entityBrowserMutationResultSchema.parse({
              action: "update",
              entity: binding.entity,
              item: entityMutationItem.parse(after),
              ...appliedMutation(
                binding.entity,
                submittedFields,
                unapplied,
                warnings,
              ),
            }),
          };
        } catch (error) {
          return { ok: false, error };
        }
      });
    },
  };
};

export const defineEntityOperations = <
  const E extends EntityKernelEntity,
  const S extends EntityBindingSchemas,
>(
  binding: EntityKernelCoreBinding<E, S>,
) => {
  const operations = buildEntityOperations(binding, false);
  const reads = buildEntityOperations(binding, true);
  return {
    ...operations,
    get: async (
      context: EntityKernelContext,
      input: Parameters<typeof operations.get>[1],
    ): Promise<z.infer<typeof entityQueryResultSchema>> =>
      // SAFETY: `defineEntityGet` validates `item` against `binding.schemas.detail`,
      // which is `binding.entity`'s exact branch of `generatedEntityGetResultSchema`.
      (await operations.get(context, input)) as z.infer<
        typeof entityQueryResultSchema
      >,
    create: async (
      context: EntityKernelContext,
      input: Parameters<typeof operations.create>[1],
    ) =>
      entityBrowserMutationResultSchema.parse(
        await operations.create(context, input),
      ),
    update: async (
      context: EntityKernelContext,
      input: Parameters<typeof operations.update>[1],
    ) =>
      entityBrowserMutationResultSchema.parse(
        await operations.update(context, input),
      ),
    createRead: async (
      context: EntityKernelContext,
      input: Parameters<typeof reads.create>[1],
    ) =>
      entityMutationReadResultSchema.parse(await reads.create(context, input)),
    updateRead: async (
      context: EntityKernelContext,
      input: Parameters<typeof reads.update>[1],
    ) =>
      entityMutationReadResultSchema.parse(await reads.update(context, input)),
  };
};

export type EntityOperations<
  E extends EntityKernelEntity = EntityKernelEntity,
> = ReturnType<typeof defineEntityOperations<E, EntityBindingSchemas>>;
