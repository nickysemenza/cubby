import { operationEffectSchema } from "@cubby/schemas/entity-integrity";
import {
  entityMutationItem,
  entityMutationAppliedFields,
} from "@cubby/schemas/entity-mutation";
import { anyShortcodeSchema } from "@cubby/schemas/identifiers";
import {
  mcpReadSelectionFields,
  mcpResultDetail,
  mcpResultDetailFields,
} from "@cubby/schemas/mcp-detail";
import { mutationSideEffectsSchema } from "@cubby/schemas/mutation-side-effects";
import { sortDirection } from "@cubby/schemas/pagination";
import {
  DEFAULT_PAGE_SIZE,
  listGroupByDimensionsSchema,
  listNestingSchema,
  listResultMembership,
  MAX_PAGE_SIZE,
  MAX_SORTS,
} from "@cubby/schemas/pagination";
import { searchableEntitySchema, searchHitSchema } from "@cubby/schemas/search";
import { relatedSearchOutSchema } from "@cubby/schemas/search-related";
import { z } from "zod";

import {
  generatedEntityRelationListCommandSchema,
  generatedEntityRelationListResultSchema,
} from "~/entity/generated/entity-relation-lists.gen";
import {
  buildBulkUpdateCommandFactory,
  buildCreateCommandSchema,
  buildUpdateCommandSchema,
  WHOLE_UNION,
} from "~/entity/model/binding-contracts";
import {
  generatedEntityBulkUpdateCommandSchema,
  generatedEntityCreateCommandSchema,
  generatedEntityGetResultSchema,
  generatedEntityListResultSchema,
  generatedEntityMergeResultSchema,
  generatedEntityMutationCreateResultSchema,
  generatedEntityMutationUpdateResultSchema,
  generatedEntityUpdateCommandSchema,
  generatedMcpEntityBulkUpdateCommandSchema,
  generatedMcpEntityCreateCommandSchema,
  generatedMcpEntityUpdateCommandSchema,
  ENTITY_SCHEMA_BINDINGS,
} from "~/server/generated/entity-bindings.gen";
import {
  generatedEntityKernelEntities,
  generatedMergeEntityKernelEntities,
  generatedMcpEntityActionEntities,
  generatedResolveEntityKernelEntities,
  generatedSearchEntityKernelEntities,
} from "~/server/generated/entity-kernel-entities.gen";
import {
  generatedBrowserEntityRelationCommandSchema,
  generatedEntityRelationMutationResultSchema,
  generatedMcpEntityRelationCommandSchema,
} from "~/server/generated/entity-relation-contracts.gen";

export const ENTITY_KERNEL_ENTITIES = generatedEntityKernelEntities;

const entityKernelEntitySchema = z.enum(ENTITY_KERNEL_ENTITIES);
/** Internal requested-field write result; distinct from a complete entity payload. */
export const entityMutationReadResultSchema = z.object({
  action: z.enum(["create", "update"]),
  entity: entityKernelEntitySchema,
  item: entityMutationItem,
  appliedFields: entityMutationAppliedFields,
  sideEffects: mutationSideEffectsSchema,
});
export type EntityKernelEntity = z.infer<typeof entityKernelEntitySchema>;

const searchableKernelEntitySchema = z.enum(
  generatedSearchEntityKernelEntities,
);

const sort = z.object({
  orderBy: z.string().min(1),
  direction: sortDirection.default("asc"),
});

const listFields = {
  filters: z.record(z.string(), z.unknown()).default({}),
  sort: z.array(sort).min(1).max(MAX_SORTS).optional(),
  pagination: z
    .object({
      pageIndex: z.number().int().min(0).default(0),
      pageSize: z
        .number()
        .int()
        .min(0)
        .max(MAX_PAGE_SIZE)
        .default(DEFAULT_PAGE_SIZE)
        .describe(
          "Rows per page; 0 with groupBy returns only counts and group summaries",
        ),
    })
    .optional(),
  groupBy: listGroupByDimensionsSchema.optional(),
  resultMembership: listResultMembership.optional(),
  includeCount: z.boolean().optional(),
  includeTotals: z
    .boolean()
    .optional()
    .describe(
      "Set true only when you need whole-filtered-set totals (`meta.sums`, `meta.totalLabels`); omitted/false skips the full-set aggregate scan.",
    ),
  includeSummaries: z.boolean().optional(),
  nesting: listNestingSchema
    .optional()
    .describe(
      "Entities with a list tree only: flat (default), roots, or the children of parentId; nested rows carry childCount",
    ),
  foldGroups: z.boolean().optional(),
  foldGroupLeaderId: z.string().min(1).optional(),
};

const resultDetail = mcpResultDetail;
export const resultDetailFields = z.object(mcpResultDetailFields);

type McpListEntity = (typeof generatedMcpEntityActionEntities)["list"][number];
const mcpListCommandFor = (entity: McpListEntity) => {
  const binding = ENTITY_SCHEMA_BINDINGS[entity];
  // Widened before the chained calls: `.default` over a union of every
  // entity's typed filter object is not a callable union. The kernel
  // re-validates `filters` with the entity's own schema
  // (`entity-operations.ts`), so the command carries the loose shape.
  const entityFilters: z.ZodObject = binding.filters;
  // One id or several, like every list filter.
  const ids = z
    .union([binding.id, z.array(binding.id).min(1).max(500)])
    .transform((value) => (Array.isArray(value) ? value : [value]));
  const filters = entityFilters
    .extend({ ids: ids.optional() })
    .strict()
    .default({});
  return z.object({
    action: z.literal("list"),
    entity: z.literal(entity),
    filters,
    sort: listFields.sort,
    // MCP publishes cursor/pageSize in its place (`server/mcp/tools/list-page.ts`).
    pagination: listFields.pagination,
    groupBy: listFields.groupBy,
    nesting: listFields.nesting,
    resultMembership: listFields.resultMembership,
    includeTotals: listFields.includeTotals,
    ...mcpReadSelectionFields,
  });
};
const mcpListCommandSchema = (entities: readonly McpListEntity[]) => {
  const [first, ...rest] = entities.map(mcpListCommandFor);
  return first ? z.union([first, ...rest]) : z.never();
};

const entityQueryCommandSchema = z.union([
  z.discriminatedUnion("action", [
    z.object({
      action: z.literal("get"),
      entity: entityKernelEntitySchema,
      id: z.string().min(1),
      missing: z.enum(["error", "null"]).default("error"),
    }),
    z.object({
      action: z.literal("list"),
      entity: entityKernelEntitySchema,
      ...listFields,
    }),
    z.object({
      action: z.literal("search"),
      entity: searchableKernelEntitySchema,
      query: z.string().trim().min(1).max(100),
      limit: z.number().int().min(1).max(50).default(5),
      semantic: z.boolean().default(true),
    }),
  ]),
  // Built only when nothing above matched: it covers every relation.
  z.lazy(() => generatedEntityRelationListCommandSchema),
]);

// Images are deliberately absent: image creation is an upload workflow, not a
// row CRUD action. The kernel exposes its real list/get/update/delete
// surface without inventing a dishonest `create` command.
const mergeableEntitySchema = z.enum(generatedMergeEntityKernelEntities);

const uniqueEntityIdsSchema = z
  .array(z.string().min(1))
  .min(1)
  .max(500)
  .refine((ids) => new Set(ids).size === ids.length, {
    message: "entity IDs must be unique",
  });

const deleteCommandSchema = z.object({
  action: z.literal("delete"),
  entity: entityKernelEntitySchema,
  ids: uniqueEntityIdsSchema,
});
/**
 * Bulk field patch over the same id bound bulk delete uses. `data` is the
 * entity's own update schema narrowed to the fields its literal spec declares
 * from the normal update roster, so an undeclared field is refused here
 * rather than in a repository.
 */
export const entityBulkUpdateCommandSchema =
  generatedEntityBulkUpdateCommandSchema(uniqueEntityIdsSchema);

const resolvableEntitySchema = z.enum(generatedResolveEntityKernelEntities);

/**
 * `capabilities.resolve`: names → live rows; `create: true` inserts the
 * misses (refused when the declaration says `createMissing: false`). Served
 * by `resolveEntity`, beside `entityCommandSchema` rather than in it, so the
 * transports' exhaustive command/result unions opt in explicitly.
 */
export const entityResolveCommandSchema = z.object({
  action: z.literal("resolve"),
  entity: resolvableEntitySchema,
  names: z.array(z.string().max(500)).min(1).max(1000),
  create: z.boolean().default(false),
});

/**
 * Per field `entity.mergePreview` reports as a conflict, the candidate value
 * the survivor keeps. Applied in the merge's transaction, so a refused merge
 * leaves the survivor unchanged.
 */
const mergeSurvivorValues = z.record(z.string(), z.json()).optional();

/** Strictly serializable commands exposed by the generic browser transport. */
export const entityBrowserMutationCommandSchema = z.union([
  generatedEntityCreateCommandSchema,
  generatedEntityUpdateCommandSchema,
  deleteCommandSchema,
  entityBulkUpdateCommandSchema,
  generatedBrowserEntityRelationCommandSchema,
  // `data` is the entity's own merge input, parsed by its merge port.
  z.object({
    action: z.literal("merge"),
    entity: mergeableEntitySchema,
    data: z.record(z.string(), z.unknown()),
    survivorValues: mergeSurvivorValues,
  }),
]);

export const entityCommandSchema = z.union([
  entityQueryCommandSchema,
  entityBrowserMutationCommandSchema,
]);

/**
 * MCP ingress, one schema per kernel verb (`server/mcp/kernel-actions.ts`
 * binds each to an `entity_read` / `entity` action). Generated from the
 * executable actions each literal exposes.
 */
export const entityMcpGetCommandSchema = z.object({
  action: z.literal("get"),
  entity: z.enum(generatedMcpEntityActionEntities.get),
  id: anyShortcodeSchema(generatedMcpEntityActionEntities.get),
  missing: z.enum(["error", "null"]).default("error"),
  ...mcpReadSelectionFields,
});
export const entityMcpListCommandSchema = mcpListCommandSchema(
  generatedMcpEntityActionEntities.list,
);
export const entityMcpSearchCommandSchema = z.object({
  action: z.literal("search"),
  entity: z.enum(generatedMcpEntityActionEntities.search),
  query: z.string().trim().min(1).max(100),
  limit: z.number().int().min(1).max(50).default(5),
  semantic: z.boolean().default(true),
});
export const entityMcpCreateCommandSchema =
  generatedMcpEntityCreateCommandSchema.and(resultDetailFields);
export const entityMcpUpdateCommandSchema =
  generatedMcpEntityUpdateCommandSchema.and(resultDetailFields);
export const entityMcpDeleteCommandSchema = deleteCommandSchema.extend({
  entity: z.enum(generatedMcpEntityActionEntities.delete),
});
export const entityMcpBulkUpdateCommandSchema =
  generatedMcpEntityBulkUpdateCommandSchema(uniqueEntityIdsSchema);
export const entityMcpRelationCommandSchema =
  generatedMcpEntityRelationCommandSchema;

type McpAction = keyof typeof generatedMcpEntityActionEntities;
/** The entities when every one of them has `action`, else undefined. */
export const mcpActionEntities = <Action extends McpAction>(
  action: Action,
  entities: readonly string[],
):
  | readonly (typeof generatedMcpEntityActionEntities)[Action][number][]
  | undefined => {
  const roster: readonly string[] = generatedMcpEntityActionEntities[action];
  return entities.every((entity) => roster.includes(entity))
    ? // SAFETY: every entity is in the generated roster of `action`.
      (entities as readonly (typeof generatedMcpEntityActionEntities)[Action][number][])
    : undefined;
};
/**
 * The ingress of a verb for the entities one call names, so a cold isolate
 * builds their schemas and no other entity's.
 */
export const mcpEntityCommandFor = {
  list: mcpListCommandSchema,
  create: (
    entities: readonly (typeof generatedMcpEntityActionEntities)["create"][number][],
  ) => buildCreateCommandSchema(ENTITY_SCHEMA_BINDINGS, entities, WHOLE_UNION),
  update: (
    entities: readonly (typeof generatedMcpEntityActionEntities)["update"][number][],
  ) => buildUpdateCommandSchema(ENTITY_SCHEMA_BINDINGS, entities, WHOLE_UNION),
  bulkUpdate: (
    entities: readonly (typeof generatedMcpEntityActionEntities)["bulkUpdate"][number][],
  ) =>
    buildBulkUpdateCommandFactory(
      ENTITY_SCHEMA_BINDINGS,
      entities,
      WHOLE_UNION,
    )(uniqueEntityIdsSchema),
};
export const entityMcpMergeCommandSchema = z.object({
  action: z.literal("merge"),
  entity: z.enum(generatedMcpEntityActionEntities.merge),
  data: z.record(z.string(), z.unknown()),
  survivorValues: mergeSurvivorValues.describe(
    "Fields the records disagree on, each set to the value one of them holds, for the survivor to keep; any other field or value is refused and nothing merges.",
  ),
  resultDetail,
});

export const entityMcpReadCommandSchema = z.union([
  entityMcpGetCommandSchema,
  entityMcpListCommandSchema,
  entityMcpSearchCommandSchema,
]);

export type EntityQueryCommand = z.infer<typeof entityQueryCommandSchema>;
export type EntityMutationCommand = z.infer<
  typeof entityBrowserMutationCommandSchema
>;
export type EntityBrowserMutationCommand = z.infer<
  typeof entityBrowserMutationCommandSchema
>;
export type EntityBrowserMutationInput = z.input<
  typeof entityBrowserMutationCommandSchema
>;
export type EntityCommand = z.infer<typeof entityCommandSchema>;

export const entitySearchResultSchema = z.object({
  action: z.literal("search"),
  entity: searchableEntitySchema,
  lexical: z.array(searchHitSchema),
  semantic: relatedSearchOutSchema,
});

export const entityQueryResultSchema = z.union([
  z.discriminatedUnion("action", [
    generatedEntityGetResultSchema,
    generatedEntityListResultSchema,
    entitySearchResultSchema,
  ]),
  z.lazy(() => generatedEntityRelationListResultSchema),
]);

export const entityDeleteResultSchema = z.object({
  action: z.literal("delete"),
  entity: entityKernelEntitySchema,
  deletedReferences: z
    .array(
      z.object({ entity: entityKernelEntitySchema, id: z.string().min(1) }),
    )
    .superRefine((references, context) => {
      const seen = new Set<string>();
      for (const reference of references) {
        const key = `${reference.entity}:${reference.id}`;
        if (seen.has(key)) {
          context.addIssue({
            code: "custom",
            message: `Duplicate deleted reference: ${key}`,
          });
        }
        seen.add(key);
      }
    }),
  affectedEdges: z.array(
    z.object({
      edge: z.string().min(1),
      effect: operationEffectSchema,
      changed: z.number().int().nonnegative(),
    }),
  ),
  sideEffects: mutationSideEffectsSchema,
});
export const entityBulkUpdateResultSchema = z.object({
  action: z.literal("bulkUpdate"),
  entity: entityKernelEntitySchema,
  updatedReferences: z.array(
    z.object({ entity: entityKernelEntitySchema, id: z.string().min(1) }),
  ),
  skipped: z.array(
    z.object({
      entity: entityKernelEntitySchema,
      id: z.string().min(1),
      message: z.string().min(1),
    }),
  ),
  sideEffects: mutationSideEffectsSchema,
});
export const entityRelationMutationResultSchema =
  generatedEntityRelationMutationResultSchema;

export type EntityResolveCommand = z.input<typeof entityResolveCommandSchema>;

export const entityResolveResultSchema = z.object({
  action: z.literal("resolve"),
  entity: resolvableEntitySchema,
  /** One item per non-blank requested name, in request order. */
  items: z.array(
    z.object({
      name: z.string(),
      /** The matched or created row; null for an unresolved miss. */
      id: z.string().nullable(),
      /** An existing row matched the name or one of its declared aliases. */
      matched: z.boolean(),
      created: z.boolean(),
      /**
       * The resolved row's stored match values in declared order (its own
       * name, then aliases); empty for a miss. Differs from `name` when the
       * request matched through a casing variant or an alias.
       */
      matchValues: z.array(z.string()),
      /** Further exact matches, or a miss's closest contains-matches. */
      candidates: z.array(z.object({ id: z.string(), name: z.string() })),
    }),
  ),
  sideEffects: mutationSideEffectsSchema,
});

/** Strict wire result for browser mutations. */
export const entityBrowserMutationResultSchema = z.union([
  generatedEntityMutationCreateResultSchema,
  generatedEntityMutationUpdateResultSchema,
  entityDeleteResultSchema,
  entityBulkUpdateResultSchema,
  entityRelationMutationResultSchema,
  generatedEntityMergeResultSchema,
]);

type EntityKernelResult =
  | z.infer<typeof entityQueryResultSchema>
  | z.infer<typeof entityBrowserMutationResultSchema>;

type ResultForCommand<Command extends EntityCommand> =
  EntityKernelResult extends infer Result
    ? Result extends { action: string; entity: EntityKernelEntity }
      ? [Extract<Result["action"], Command["action"]>] extends [never]
        ? never
        : [Extract<Result["entity"], Command["entity"]>] extends [never]
          ? never
          : Result
      : never
    : never;

/**
 * The result a command of `Action` on `Entity` can return: the same
 * action/entity correlation as {@link EntityResultFor}, from the two keys alone.
 */
export type EntityResultForAction<
  Action extends string,
  Entity extends string,
> = EntityKernelResult extends infer Result
  ? Result extends { action: Action; entity: EntityKernelEntity }
    ? [Extract<Result["entity"], Entity>] extends [never]
      ? never
      : Result
    : never
  : never;

/** Preserve action/entity correlation through the small executeEntity seam. */
export type EntityResultFor<Command extends EntityCommand> =
  Command extends EntityCommand ? ResultForCommand<Command> : never;
export type EntityBrowserMutationResult = z.infer<
  typeof entityBrowserMutationResultSchema
>;
