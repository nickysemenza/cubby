import {
  declaredClassificationPolicies,
  columnClassificationPolicy,
} from "@cubby/schemas/classification-field-policy";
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
  listBatchSchema,
  listGroupSummarySchema,
  listGroupMetricSchema,
  listGroupMarginSchema,
  listGroupMembershipSchema,
  type ListGroupSummary,
  type ListGroupBy,
  type ListResultMembership,
  type PaginationParams,
} from "@cubby/schemas/pagination";
import { getErrorMessage } from "@cubby/schemas/values/error-utils";
import { z } from "zod";

import type { TimelineEntity } from "~/entity/generated/entity-timelines.gen";
import { scopedChangeIds } from "~/lib/doorbell";
import { deleteStoredObjects } from "~/server/clients/s3";
import { runAfterCommit } from "~/server/db/helpers/core";
import { withEntityWrite } from "~/server/db/money-lock";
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
import {
  AppError,
  createAppError,
  isPolicyRefusal,
} from "~/server/errors/app-error";
import { findPgError, translateDatabaseError } from "~/server/errors/db-errors";
import { ENTITY_REPOSITORY_READ_SCHEMAS } from "~/server/generated/entity-bindings.gen";
import { recordChange } from "~/server/generic/changes/repo/change";
import { publicFieldEnvelopeRows } from "~/server/generic/derived/repo/public-read";
import type { EntityTimelineImplementation } from "~/server/generic/entity-timeline/service/contracts";
import { withListGroupBy } from "~/server/generic/list/repo/list";
import { listTotalLabels } from "~/server/generic/list/repo/list-display-labels";
import {
  withChildCounts,
  withDisplayImages,
} from "~/server/generic/list/repo/list-read-adapters";
import { resolveLiveShortcode } from "~/server/generic/shortcode/repo/shortcode-resolver";
import { canonicalJson, jsonSnapshot } from "~/server/lib/canonical-json";

import type {
  EntityBindingSchemas,
  EntityInternalId,
  EntityKernelContext,
  EntityKernelCoreBinding,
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
import { parseListFilters } from "./filter-tokens";
import {
  parseGroupBy,
  parseNesting,
  parseSchema,
  parseSorts,
} from "./list-input";
import { readMutationReceiptFields } from "./repo/mutation-receipt";

type EntityListInput<TFilters = unknown> = {
  filters: TFilters;
  sort?: { orderBy: string; direction: "asc" | "desc" }[];
  pagination?: PaginationParams;
  groupBy?: ListGroupBy[];
  nesting?: unknown;
  resultMembership?: ListResultMembership;
  includeCount?: boolean;
};

const DEFAULT_PAGINATION: PaginationParams = {
  pageIndex: 0,
  pageSize: DEFAULT_PAGE_SIZE,
};

const entityListSearchSchema = z
  .object({ searchQuery: z.string().trim().min(1).max(100).optional() })
  .passthrough();

const presentSchema = <S extends z.ZodType | null>(
  schema: S,
): Extract<S, z.ZodType> =>
  z
    .custom<Extract<S, z.ZodType>>(
      (candidate) => candidate !== null && candidate !== undefined,
      "Expected an entity capability schema",
    )
    .parse(schema);

/** A list page's full-filter sums with their server-worded totals. */
const aggregates = (
  entity: EntityKernelEntity,
  sums: Record<string, number> | undefined,
  groups: ListGroupSummary[] | undefined,
  incompleteSums?: string[],
) => ({
  sums,
  totalLabels: listTotalLabels(entity, sums, incompleteSums),
  groups,
  incompleteSums,
});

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
): Promise<TResult> => {
  // Every declared write, including identity-only entities, uses the transaction-bound context.
  // Everything the adapter reaches through the context must run on the
  // transaction: a service still bound to the request pool would UPDATE a row
  // this transaction holds and wait on it forever. Its Job intents are
  // saved in the same transaction; queue wakes wait for commit.

  const apply = async (transactionDb: EntityKernelContext["db"]) => {
    const result = await write({
      ...context,
      db: transactionDb,
      services: {
        ...context.services,
        recipeCosting: context.services.recipeCosting.bindTo(transactionDb),
      },
    });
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
  return withEntityWrite(context.db, binding.entity, apply);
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

/** The submitted fields a mutation echoes, narrowed to the response fields asked for. */
const mutationOutput = async <E extends EntityKernelEntity>(
  context: EntityKernelContext,
  binding: Pick<
    EntityKernelCoreBinding<E, EntityBindingSchemas>,
    "entity" | "repository"
  >,
  result: {
    entityId: EntityInternalId<E>;
    output: { id: string };
    savedColumns?: Readonly<Record<string, unknown>>;
  },
  submittedFields: readonly string[],
  responseFields: readonly string[] | undefined,
) => {
  const receipt = await readMutationReceiptFields(
    context.db,
    binding.entity,
    result.entityId,
    submittedFields.filter(
      (key) =>
        key !== "id" && (!responseFields || responseFields.includes(key)),
    ),
    {
      scaffold: binding.repository.scaffold,
      saved: { id: result.output.id, columns: result.savedColumns },
    },
  );
  return receipt.item;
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
 * Whether a saved value is the one submitted, allowing the normalization a
 * writer applies: trimmed text, blank as null, reference shortcode case, and
 * instant formatting.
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
    return sameJson(saved, submitted);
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
      : blank(after[key]);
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
    } & MutationReadDemand<Read>,
  ) => {
    const schema = binding.schemas.updateInput;
    const read = binding.repository.updateRead;
    const responseFields = readMode
      ? mutationReadFields(binding.entity, input.fields)
      : undefined;
    const run = binding.repository.update;
    if (!schema || !run || !read)
      throw createAppError(
        "CONSTRAINT_VIOLATION",
        `${ENTITY_LABEL[binding.entity]} does not support update`,
      );
    const submitted = z.record(z.string(), z.unknown()).parse(input.data);
    const submittedFields = Object.keys(submitted);
    const runUpdate = (
      writeContext: EntityKernelContext,
      id: Parameters<typeof run>[1],
      data: Parameters<typeof run>[2],
    ) => read(writeContext, id, data, ["id"]);
    const id = parseSchema<S["id"], string>(binding.schemas.id, input.id);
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
    const updated = await withGalleryUploads(
      context,
      binding.entity,
      repositoryData,
      (adoptStagedUploads) =>
        writeWithChange(
          context,
          binding,
          async (writeContext) => {
            await adoptStagedUploads(writeContext.db);
            const existingId = await resolveLiveShortcode(
              writeContext.db,
              z.string().parse(id),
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
            const previousEmoji = await recordEmojiBeforeUpdate(
              writeContext.db,
              binding.entity,
              z.string().parse(id),
              validatedData,
            );
            const patches = await resolveCollectionPatches(
              writeContext,
              binding,
              id,
              validatedData,
            );
            const result = await runUpdate(
              writeContext,
              id,
              patches.size
                ? parseSchema(updateSchema, {
                    ...authoredInput,
                    ...Object.fromEntries(patches),
                  })
                : repositoryData,
            );
            await writeRecordEmoji(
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
              validatedData,
            );
            // Read back, never echo: a writer can accept an edit it did not apply.
            const unapplied = before
              ? unappliedFields(
                  binding.entity,
                  submitted,
                  before,
                  await savedFields(
                    writeContext,
                    binding,
                    result.entityId,
                    submittedFields,
                  ),
                )
              : [];
            return {
              ...result,
              unapplied,
              output: await mutationOutput(
                writeContext,
                binding,
                result,
                submittedFields,
                responseFields,
              ),
            };
          },
          alreadyGated,
        ),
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

const buildEntityOperations = <
  const E extends EntityKernelEntity,
  const S extends EntityBindingSchemas,
  const Read extends boolean,
>(
  binding: EntityKernelCoreBinding<E, S>,
  readMode: Read,
) => {
  const update = buildUpdateOperation(binding, readMode);
  // Each bulk row owns a savepoint so a policy refusal can roll back just that row.
  const updateRow = buildUpdateOperation(binding, false, true);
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
            resultMembership: input.resultMembership,
          }),
          groupBy,
        ),
        sorts,
        pagination,
        undefined,
        input.includeCount,
      );
      const page = {
        ...rawPage,
        data: withDisplayImages(
          withChildCounts(
            rawPage.data.map((row) =>
              binding.schemas.repositoryList.parse(row),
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
          withChildCounts(enveloped, mediaPage.data),
          mediaPage.count,
          {
            hasNextPage: mediaPage.hasNextPage,
            unresolvedCount:
              "unresolvedCount" in mediaPage
                ? z
                    .number()
                    .int()
                    .nonnegative()
                    .optional()
                    .parse(mediaPage.unresolvedCount)
                : undefined,
            ...aggregates(
              binding.entity,
              "sums" in mediaPage
                ? z
                    .record(z.string(), z.number())
                    .optional()
                    .parse(mediaPage.sums)
                : undefined,
              "groups" in mediaPage
                ? z
                    .array(listGroupSummarySchema)
                    .optional()
                    .parse(mediaPage.groups)
                : undefined,
              "incompleteSums" in mediaPage
                ? z.array(z.string()).optional().parse(mediaPage.incompleteSums)
                : undefined,
            ),
            margins:
              "margins" in mediaPage
                ? z
                    .array(listGroupMarginSchema)
                    .optional()
                    .parse(mediaPage.margins)
                : undefined,
            metrics:
              "metrics" in mediaPage
                ? z
                    .record(z.string(), listGroupMetricSchema)
                    .optional()
                    .parse(mediaPage.metrics)
                : undefined,
            memberships:
              "memberships" in mediaPage
                ? z
                    .array(listGroupMembershipSchema)
                    .optional()
                    .parse(mediaPage.memberships)
                : undefined,
            membershipCount:
              "membershipCount" in mediaPage
                ? z
                    .number()
                    .int()
                    .nonnegative()
                    .optional()
                    .parse(mediaPage.membershipCount)
                : undefined,
            batches:
              "batches" in mediaPage
                ? z.array(listBatchSchema).optional().parse(mediaPage.batches)
                : undefined,
          },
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
      const read = binding.repository.createRead;
      const responseFields = readMode
        ? mutationReadFields(binding.entity, input.fields)
        : undefined;
      const run = binding.repository.create;
      if (!schema || !run || !read)
        throw createAppError(
          "CONSTRAINT_VIOLATION",
          `${ENTITY_LABEL[binding.entity]} does not support create`,
        );
      const submitted = z.record(z.string(), z.unknown()).parse(input.data);
      const submittedFields = Object.keys(submitted);
      const runCreate = (
        writeContext: EntityKernelContext,
        data: Parameters<typeof run>[1],
      ) => read(writeContext, data, ["id"]);
      const validatedData = parseSchema(
        presentSchema<S["createInput"]>(schema),
        normalizeRecordEmoji(binding.entity, input.data),
      );
      const repositoryData = parseSchema(
        presentSchema<S["createInput"]>(schema),
        repositoryRecordInput(binding.entity, validatedData),
      );
      const created = await withGalleryUploads(
        context,
        binding.entity,
        repositoryData,
        (adoptStagedUploads) =>
          writeWithChange(context, binding, async (writeContext) => {
            await adoptStagedUploads(writeContext.db);
            const result = await runCreate(writeContext, repositoryData);
            await writeRecordEmoji(
              writeContext.db,
              writeContext.actorContext,
              binding.entity,
              result.entityId,
              validatedData,
            );
            return {
              ...result,
              unapplied: unappliedFields(
                binding.entity,
                submitted,
                null,
                await savedFields(
                  writeContext,
                  binding,
                  result.entityId,
                  submittedFields,
                ),
              ),
              output: await mutationOutput(
                writeContext,
                binding,
                result,
                submittedFields,
                responseFields,
              ),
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
      if (
        !Object.values(
          z.record(z.string(), z.unknown()).parse(validatedData),
        ).some((value) => value !== undefined)
      )
        throw createAppError(
          "CONSTRAINT_VIOLATION",
          "A bulk patch must supply at least one field.",
        );
      const fields = Object.keys(
        z.record(z.string(), z.unknown()).parse(validatedData),
      );
      const governed = fields.some(
        (field) =>
          Object.values(declaredClassificationPolicies).some(
            (policy) =>
              policy.target.entity === binding.entity &&
              policy.fields.some((item) => item.field === field),
          ) ||
          (columnClassificationPolicy("spendingCategory.productExpectation")
            .target.entity === binding.entity &&
            field ===
              columnClassificationPolicy("spendingCategory.productExpectation")
                .target.field),
      );
      let offending: string | undefined;
      let updated: {
        updatedReferences: { entity: E; id: string }[];
        skipped: { entity: E; id: string; message: string }[];
      };
      try {
        const runBulk = async (db: EntityKernelContext["db"]) => {
          const writeContext = {
            ...context,
            db,
            services: {
              ...context.services,
              recipeCosting: context.services.recipeCosting.bindTo(db),
            },
          };
          const updatedReferences: { entity: E; id: string }[] = [];
          const skipped: { entity: E; id: string; message: string }[] = [];
          if (
            !governed &&
            canUpdateColumns(
              binding.entity,
              validatedData,
              binding.repository.updatePolicy,
            )
          ) {
            await updateColumns(
              writeContext,
              binding.entity,
              input.ids,
              validatedData,
            );
            updatedReferences.push(
              ...input.ids.map((id) => ({
                entity: binding.entity,
                id,
              })),
            );
          } else {
            for (const id of input.ids) {
              offending = id;
              try {
                const runRow = async (rowDb: EntityKernelContext["db"]) => {
                  const rowContext = {
                    ...writeContext,
                    db: rowDb,
                    services: {
                      ...writeContext.services,
                      recipeCosting:
                        context.services.recipeCosting.bindTo(rowDb),
                    },
                  };
                  const parsedId = parseSchema<S["id"], string>(
                    binding.schemas.id,
                    id,
                  );
                  const data = Object.assign(
                    {},
                    validatedData,
                    Object.fromEntries(
                      await resolveCollectionPatches(
                        rowContext,
                        binding,
                        parsedId,
                        validatedData,
                        { bulk: true },
                      ),
                    ),
                  );
                  await updateRow(rowContext, { id, data });
                };
                await withEntityWrite(db, binding.entity, runRow);
                updatedReferences.push({ entity: binding.entity, id });
              } catch (error) {
                const refusal = isPolicyRefusal(error)
                  ? error
                  : translateDatabaseError(error);
                if (!isPolicyRefusal(refusal)) throw error;
                skipped.push({
                  entity: binding.entity,
                  id,
                  message: refusal.message,
                });
              }
            }
          }
          if (updatedReferences.length)
            await recordChange(db, {
              kind: "source",
              categories: [binding.entity],
            });
          return { updatedReferences, skipped };
        };
        updated = await withEntityWrite(context.db, binding.entity, runBulk);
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
      return entityBulkUpdateResultSchema.parse({
        action: "bulkUpdate",
        entity: binding.entity,
        updatedReferences: updated.updatedReferences,
        skipped: updated.skipped,
        sideEffects: EMPTY_MUTATION_SIDE_EFFECTS,
      });
    },
  };
};

const defineEntityOperations = <
  const E extends EntityKernelEntity,
  const S extends EntityBindingSchemas,
>(
  binding: EntityKernelCoreBinding<E, S>,
) => {
  const operations = buildEntityOperations(binding, false);
  const reads = buildEntityOperations(binding, true);
  return {
    ...operations,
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

export type CorrelatedEntityKernelBindings = {
  [E in EntityKernelEntity]: EntityKernelCoreBinding<E>;
};

export type EntityTimelineBindingMap = {
  [E in TimelineEntity]?: EntityTimelineImplementation<E>;
};

type EntityKernelOperationMap<Bindings extends CorrelatedEntityKernelBindings> =
  {
    readonly [
      E in keyof Bindings & EntityKernelEntity
    ]: Bindings[E] extends EntityKernelCoreBinding<E, infer S>
      ? ReturnType<typeof defineEntityOperations<E, S>>
      : never;
  };

/** Build every entity's correlated kernel operations map from data-only generated bindings. */
export function defineEntityOperationMap<
  const Bindings extends CorrelatedEntityKernelBindings,
>(bindings: Bindings): EntityKernelOperationMap<Bindings> {
  // SAFETY: each entry preserves its entity-correlated `defineEntityOperations` return type.
  return Object.fromEntries(
    Object.entries(bindings).map(([entity, binding]) => [
      entity,
      defineEntityOperations(binding as never),
    ]),
  ) as EntityKernelOperationMap<Bindings>;
}
