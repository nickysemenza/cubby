import type { ActorContext } from "@cubby/schemas/context";
import type { OperationDisposition } from "@cubby/schemas/entity-integrity";
import type { EntityId } from "@cubby/schemas/identifiers";
import type { PaginationParams, SortParams } from "@cubby/schemas/pagination";
import { type output as ZodOutput, type ZodSchema, z } from "zod";

import type { ListReadRow } from "~/entity/model/list-read-fields";
import type { USDAClient } from "~/server/clients/usda";
import type { Database } from "~/server/db";
import type { ListReadIntent } from "~/server/db/helpers/query";
import type { ExpenseLineRoleClassifier } from "~/server/domains/expense/repo/line-role-classifier";
import type { MealMutationHooks } from "~/server/domains/meal/repo/crud";
import type { UpcLookupService } from "~/server/domains/product/service/upc-lookup";
import type { RecipeCostingService } from "~/server/domains/recipe/repo/recipe-costing";
import type { TaskMutationHooks } from "~/server/domains/task/repo/crud";
import type { USDAService } from "~/server/domains/usda-food/service/usda.service";
import type {
  EntitySchemaBindingEntity,
  EntitySchemaBindingMap,
} from "~/server/generated/entity-bindings.gen";
import type { PageFieldReadContexts } from "~/server/generic/derived/repo/read-context";
import type { ListPreparationScope } from "~/server/generic/list/repo/field-compiler";
import type { EntityListScaffold } from "~/server/generic/list/repo/list";
import type {
  ListProjection,
  ListReadPage,
} from "~/server/generic/list/repo/list-contracts";
export interface EntityKernelContext {
  /**
   * The operation's single database adapter: authoritative for strong
   * operations, the request-selected one for eligible bounded-stale reads.
   */
  db: Database;
  actorContext: ActorContext;
  usdaClient: USDAClient;
  /** Optional service facade for specialized MCP reads outside the kernel. */
  usdaService?: USDAService;
  upcLookupClient: UpcLookupService;
  services: {
    recipeCosting: RecipeCostingService;
    /** The Expense line-role Decision for creates that leave the role unset. */
    expenseLineRole: ExpenseLineRoleClassifier;
  };
  /** Internal protocol metadata for a transactional CalDAV stale-write check. */
  caldavHooks?: { meal?: MealMutationHooks; task?: TaskMutationHooks };
}

/**
 * Builds kernel services bound to one database handle. Repos that run kernel
 * commands take this from their caller so they can bind it to their own
 * transaction without importing the request layer.
 */
export type KernelServicesFor = (
  db: Database,
) => Omit<EntityKernelContext, "actorContext">;

const isEntityKernelContext = (value: unknown): value is EntityKernelContext =>
  typeof value === "object" &&
  value !== null &&
  "db" in value &&
  "actorContext" in value &&
  "usdaClient" in value &&
  "upcLookupClient" in value &&
  "services" in value;

/** Validate the explicitly injected MCP capability at the auth boundary. */
export const entityKernelContextSchema = z.custom<EntityKernelContext>(
  isEntityKernelContext,
  "expected an entity-kernel request context",
);

export interface EntityMutationReference<
  E extends EntitySchemaBindingEntity = EntitySchemaBindingEntity,
> {
  entity: E;
  id: string;
}

const entityMutationReferences = <E extends EntitySchemaBindingEntity>(
  entity: E,
  ids: readonly string[],
): EntityMutationReference<E>[] => ids.map((id) => ({ entity, id }));

/**
 * `deletedReferences` for a delete that also detached images: the entity's
 * own ids plus whatever image shortcodes came off it.
 */
export const deletedWithImages = <E extends EntitySchemaBindingEntity>(
  entity: E,
  shortcodes: readonly string[],
  imageShortcodes: readonly string[],
): EntityMutationReference[] => [
  ...entityMutationReferences(entity, shortcodes),
  ...entityMutationReferences("image", imageShortcodes),
];

export interface EntityKernelDeleteResult {
  deletedReferences: EntityMutationReference[];
  detachedImageKeys?: string[];
  affectedEdges?: Array<{
    edge: string;
    effect: OperationDisposition["effect"];
    changed: number;
  }>;
}

type SchemaOutput<S> = S extends ZodSchema ? ZodOutput<S> : never;
type UnparsedEntityOutput = Parameters<ZodSchema["parse"]>[0];
type SchemasFor<E extends EntitySchemaBindingEntity> =
  EntitySchemaBindingMap[E];
export interface EntityBindingSchemas {
  id: ZodSchema;
  filters: ZodSchema;
  createInput: ZodSchema | null;
  updateInput: ZodSchema | null;
  bulkUpdateInput: ZodSchema | null;
  output: ZodSchema;
  detail: ZodSchema;
  list: ZodSchema;
  repositoryDetail: ZodSchema;
  repositoryList: ZodSchema;
  repositoryOutput: ZodSchema;
}

export type EntityCreateInput<E extends EntitySchemaBindingEntity> =
  SchemaOutput<SchemasFor<E>["createInput"]>;
export type EntityPublicOutput<E extends EntitySchemaBindingEntity> =
  SchemaOutput<SchemasFor<E>["output"]>;

/** Parse a public entity output through the schema owned by the same entity. */
export async function parseEntityPublicOutput<
  E extends EntitySchemaBindingEntity,
>(entity: E, value: UnparsedEntityOutput): Promise<EntityPublicOutput<E>> {
  const { ENTITY_SCHEMA_BINDINGS } =
    await import("~/server/generated/entity-bindings.gen");
  const parsed = ENTITY_SCHEMA_BINDINGS[entity].output.parse(value);
  // SAFETY: E selects this exact entry in the generated schema binding map;
  // `.parse` above applies that entry's transformations before restoration.
  return parsed as EntityPublicOutput<E>;
}

export type EntityInternalId<E extends EntitySchemaBindingEntity> = EntityId<E>;

export interface EntitySortContract {
  fields: readonly [string, ...string[]];
  default: string;
  direction: "asc" | "desc";
}

export interface EntityLifecycleContract {
  delete: Record<string, OperationDisposition>;
  merge?: Record<string, OperationDisposition>;
}

export interface EntityRepositoryWriteResult<
  E extends EntitySchemaBindingEntity,
  S extends EntityBindingSchemas,
  TOutput = ZodOutput<S["repositoryOutput"]>,
> {
  output: TOutput;
  /** Authored columns from RETURNING that later writer steps leave untouched. */
  savedColumns?: Readonly<Record<string, unknown>>;
  entityId: EntityInternalId<E>;
  detachedImageKeys?: string[];
  /** Best-effort follow-up failures, surfaced as `sideEffects.warnings`. */
  warnings?: readonly string[];
}

type PresentSchemaOutput<S> = ZodOutput<Extract<S, ZodSchema>>;

/**
 * The kernel's view of a repository (`defineRepository` in
 * `repo/repository.ts`). A write method is absent when the declaration does
 * not grant that action; the kernel refuses the command.
 */
export type EntityRepository<
  E extends EntitySchemaBindingEntity,
  S extends EntityBindingSchemas = SchemasFor<E>,
> = {
  /**
   * The entity's list scaffold: facets, selection ids, counts, totals and
   * connection rows reach the entity's filtered population only through it.
   */
  scaffold: EntityListScaffold;
  /** A page; the projection defaults to the scaffold's list fields. */
  listRead(
    ctx: EntityKernelContext,
    filters: ZodOutput<S["filters"]>,
    sorts: SortParams[],
    pagination: PaginationParams,
    projection?: ListProjection,
    readIntent?: Extract<ListReadIntent, "page" | "count">,
    preparation?: ListPreparationScope,
    includeCount?: boolean,
    includeSummaries?: boolean,
  ): Promise<ListReadPage<ListReadRow>>;
  /** Live records by public id; the projection defaults to the detail fields. */
  read(
    ctx: EntityKernelContext,
    ids: readonly ZodOutput<S["id"]>[],
    projection?: ListProjection,
  ): Promise<{ data: ListReadRow[]; fieldReads?: PageFieldReadContexts }>;
  updatePolicy?: { recordFields: readonly string[] };
  /** One live record by public id, parsed as the detail output. */
  get(
    ctx: EntityKernelContext,
    id: ZodOutput<S["id"]>,
  ): Promise<ZodOutput<S["repositoryDetail"]> | null>;
  create?(
    ctx: EntityKernelContext,
    data: PresentSchemaOutput<S["createInput"]>,
  ): Promise<EntityRepositoryWriteResult<E, S>>;
  /** Same write, with explicitly requested response fields; never a partial full output. */
  createRead?(
    ctx: EntityKernelContext,
    data: PresentSchemaOutput<S["createInput"]>,
    fields: readonly string[],
  ): Promise<EntityRepositoryWriteResult<E, S, ListReadRow>>;
  update?(
    ctx: EntityKernelContext,
    id: ZodOutput<S["id"]>,
    data: PresentSchemaOutput<S["updateInput"]>,
  ): Promise<EntityRepositoryWriteResult<E, S>>;
  updateRead?(
    ctx: EntityKernelContext,
    id: ZodOutput<S["id"]>,
    data: PresentSchemaOutput<S["updateInput"]>,
    fields: readonly string[],
  ): Promise<EntityRepositoryWriteResult<E, S, ListReadRow>>;
  delete?(
    ctx: EntityKernelContext,
    ids: ZodOutput<S["id"]>[],
  ): Promise<EntityKernelDeleteResult>;
};

export interface EntityMergePort<
  E extends EntitySchemaBindingEntity,
  SInput extends ZodSchema,
  SOutput extends ZodSchema,
  TItem,
  TSummary,
> {
  input: SInput;
  output: SOutput;
  item: (output: ZodOutput<SOutput>) => TItem;
  summary: (output: ZodOutput<SOutput>) => TSummary;
  execute: (
    ctx: EntityKernelContext,
    input: ZodOutput<SInput>,
  ) => Promise<{
    output: ZodOutput<SOutput>;
    entityId: EntityInternalId<E> | null;
    detachedImageKeys?: string[];
  }>;
  /**
   * Member-worded refusals this merge plan would raise from the entity's own
   * rules (beyond blocking connection dispositions), for `entity.mergePreview`.
   * Read-only and advisory: `execute` re-validates.
   */
  blockers?: (
    ctx: EntityKernelContext,
    input: ZodOutput<SInput>,
  ) => Promise<string[]>;
}

export interface EntityKernelCoreBinding<
  E extends EntitySchemaBindingEntity,
  S extends EntityBindingSchemas = SchemasFor<E>,
> {
  entity: E;
  schemas: S;
  sort: EntitySortContract;
  lifecycle: EntityLifecycleContract;
  repository: EntityRepository<E, S>;
}

/** The read surface omits lifecycle and mutation ports. */
export type EntityKernelReadBinding<
  E extends EntitySchemaBindingEntity,
  S extends EntityBindingSchemas = SchemasFor<E>,
> = Pick<EntityKernelCoreBinding<E, S>, "entity" | "schemas" | "sort"> & {
  repository: Pick<EntityRepository<E, S>, "scaffold" | "listRead" | "read">;
};
