import { entityFieldEnvelopeSchemas } from "@cubby/schemas/entity-field-envelopes";
import type { ShortcodeEntity } from "@cubby/schemas/entity-manifest";
import {
  entityMutationAppliedFields,
  entityMutationItemFor,
} from "@cubby/schemas/entity-mutation";
import { shortcodeSchema } from "@cubby/schemas/identifiers";
import { mutationSideEffectsSchema } from "@cubby/schemas/mutation-side-effects";
import {
  listChildCountSchema,
  listGroupDiffSchema,
  listGroupFoldSchema,
  paginatedMetaSchema,
} from "@cubby/schemas/pagination";
import { lazyRecord } from "@cubby/schemas/values/record";
import type { ShortcodeFor } from "@cubby/schemas/values/shortcode";
import { z } from "zod";

type SchemaBindingEntry = Readonly<{
  createInput: z.ZodType | null;
  updateInput: z.ZodType | null;
  bulkUpdateInput: z.ZodType | null;
}>;

type SchemaBindingsRecord = Readonly<Record<string, SchemaBindingEntry>>;

type EntityEnvelopeMap = typeof entityFieldEnvelopeSchemas;
type EnvelopeEntity = keyof EntityEnvelopeMap;

type EntityBinding<Bindings extends SchemaBindingsRecord> = {
  crud: Bindings[keyof Bindings] | null;
};

type CreateCommandOutput<
  Bindings extends SchemaBindingsRecord,
  Entities extends readonly (keyof Bindings & string)[],
> = {
  [E in Entities[number]]: Bindings[E]["createInput"] extends z.ZodType
    ? {
        action: "create";
        entity: E;
        data: z.output<Bindings[E]["createInput"]>;
      }
    : never;
}[Entities[number]];

type CreateCommandInput<
  Bindings extends SchemaBindingsRecord,
  Entities extends readonly (keyof Bindings & string)[],
> = {
  [E in Entities[number]]: Bindings[E]["createInput"] extends z.ZodType
    ? {
        action: "create";
        entity: E;
        data: z.input<Bindings[E]["createInput"]>;
      }
    : never;
}[Entities[number]];

type UpdateCommandOutput<
  Bindings extends SchemaBindingsRecord,
  Entities extends readonly (keyof Bindings & ShortcodeEntity)[],
> = {
  [E in Entities[number]]: Bindings[E]["updateInput"] extends z.ZodType
    ? {
        action: "update";
        entity: E;
        id: ShortcodeFor<E>;
        data: z.output<Bindings[E]["updateInput"]>;
      }
    : never;
}[Entities[number]];

type UpdateCommandInput<
  Bindings extends SchemaBindingsRecord,
  Entities extends readonly (keyof Bindings & ShortcodeEntity)[],
> = {
  [E in Entities[number]]: Bindings[E]["updateInput"] extends z.ZodType
    ? {
        action: "update";
        entity: E;
        id: string;
        data: z.input<Bindings[E]["updateInput"]>;
      }
    : never;
}[Entities[number]];

type BulkUpdateCommandOutput<
  Bindings extends SchemaBindingsRecord,
  Entities extends readonly (keyof Bindings & string)[],
> = {
  [E in Entities[number]]: Bindings[E]["bulkUpdateInput"] extends z.ZodType
    ? {
        action: "bulkUpdate";
        entity: E;
        ids: string[];
        data: z.output<Bindings[E]["bulkUpdateInput"]>;
      }
    : never;
}[Entities[number]];

type BulkUpdateCommandInput<
  Bindings extends SchemaBindingsRecord,
  Entities extends readonly (keyof Bindings & string)[],
> = {
  [E in Entities[number]]: Bindings[E]["bulkUpdateInput"] extends z.ZodType
    ? {
        action: "bulkUpdate";
        entity: E;
        ids: string[];
        data: z.input<Bindings[E]["bulkUpdateInput"]>;
      }
    : never;
}[Entities[number]];

type MutationResultOutput<
  Action extends "create" | "update",
  Entities extends readonly EnvelopeEntity[],
> = {
  [E in Entities[number]]: {
    action: Action;
    entity: E;
    item: z.output<ReturnType<typeof entityMutationItemFor<E>>>;
    appliedFields: z.output<typeof entityMutationAppliedFields>;
    sideEffects: z.output<typeof mutationSideEffectsSchema>;
  };
}[Entities[number]];

type MutationResultInput<
  Action extends "create" | "update",
  Entities extends readonly EnvelopeEntity[],
> = {
  [E in Entities[number]]: {
    action: Action;
    entity: E;
    item: z.input<ReturnType<typeof entityMutationItemFor<E>>>;
    appliedFields: z.input<typeof entityMutationAppliedFields>;
    sideEffects: z.input<typeof mutationSideEffectsSchema>;
  };
}[Entities[number]];

type GetResultOutput<
  Projection extends "detail" | "mcpDetail",
  Entities extends readonly EnvelopeEntity[],
> = {
  [E in Entities[number]]: {
    action: "get";
    entity: E;
    item: z.output<EntityEnvelopeMap[E][Projection]> | null;
  };
}[Entities[number]];

type GetResultInput<
  Projection extends "detail" | "mcpDetail",
  Entities extends readonly EnvelopeEntity[],
> = {
  [E in Entities[number]]: {
    action: "get";
    entity: E;
    item: z.input<EntityEnvelopeMap[E][Projection]> | null;
  };
}[Entities[number]];

type ListItemOutput<
  E extends EnvelopeEntity,
  Projection extends "list" | "mcpList",
  TreeEntities extends readonly string[],
> = E extends TreeEntities[number]
  ? z.output<EntityEnvelopeMap[E][Projection]> & {
      childCount: z.output<typeof listChildCountSchema>;
    }
  : z.output<EntityEnvelopeMap[E][Projection]>;

type ListItemInput<
  E extends EnvelopeEntity,
  Projection extends "list" | "mcpList",
  TreeEntities extends readonly string[],
> = E extends TreeEntities[number]
  ? z.input<EntityEnvelopeMap[E][Projection]> & {
      childCount?: z.input<typeof listChildCountSchema>;
    }
  : z.input<EntityEnvelopeMap[E][Projection]>;

type ListResultOutput<
  Projection extends "list" | "mcpList",
  Entities extends readonly EnvelopeEntity[],
  TreeEntities extends readonly string[],
> = {
  [E in Entities[number]]: {
    action: "list";
    entity: E;
    items: ListItemOutput<E, Projection, TreeEntities>[];
    meta: z.output<typeof paginatedMetaSchema>;
  };
}[Entities[number]];

type ListResultInput<
  Projection extends "list" | "mcpList",
  Entities extends readonly EnvelopeEntity[],
  TreeEntities extends readonly string[],
> = {
  [E in Entities[number]]: {
    action: "list";
    entity: E;
    items: ListItemInput<E, Projection, TreeEntities>[];
    meta: z.input<typeof paginatedMetaSchema>;
  };
}[Entities[number]];

type MergeResultOutput<
  Projection extends "output" | "mcpOutput",
  Entities extends readonly EnvelopeEntity[],
> = {
  [E in Entities[number]]: {
    action: "merge";
    entity: E;
    item: z.output<EntityEnvelopeMap[E][Projection]>;
    mergeSummary: z.output<ReturnType<typeof z.json>>;
    sideEffects: z.output<typeof mutationSideEffectsSchema>;
  };
}[Entities[number]];

type MergeResultInput<
  Projection extends "output" | "mcpOutput",
  Entities extends readonly EnvelopeEntity[],
> = {
  [E in Entities[number]]: {
    action: "merge";
    entity: E;
    item: z.input<EntityEnvelopeMap[E][Projection]>;
    mergeSummary: z.input<ReturnType<typeof z.json>>;
    sideEffects: z.input<typeof mutationSideEffectsSchema>;
  };
}[Entities[number]];

export type ExactType<T> = T;
export type EntitySchemaBindingKey<T> = keyof T;

export function buildEntityCrudBindings<
  const Bindings extends SchemaBindingsRecord,
>(
  bindings: Bindings,
  shortcodeEntities: readonly ShortcodeEntity[],
): Record<ShortcodeEntity, EntityBinding<Bindings>> {
  // SAFETY: `EntityBinding` only names the narrower type of this same check.
  return lazyRecord(shortcodeEntities, (entity) => {
    const binding = bindings[entity];
    const crud =
      binding && binding.createInput !== null && binding.updateInput !== null
        ? binding
        : null;
    return { crud };
  }) as Record<ShortcodeEntity, EntityBinding<Bindings>>;
}

/**
 * How a union over `entity` is built. MCP reads its variants to publish and
 * narrow them, so it needs the "whole" union; a transport only parses.
 */
type EntityUnionMode = "byEntity" | "whole";
export const WHOLE_UNION = "whole";

const named = z.object({ entity: z.string() });

/**
 * A union discriminated by `entity` that builds a variant when a value first
 * names it, so a command for one entity does not build every entity's schema.
 * Anything else (an unknown entity, a JSON Schema) reads the whole union.
 */
export function entityUnion<E extends string, T extends z.ZodObject>(
  action: string,
  entities: readonly E[],
  variantOf: (entity: E) => T,
  mode: EntityUnionMode,
): z.ZodType {
  if (entities.length === 0) return z.never();
  const variants = lazyRecord(entities, variantOf);
  const whole = () =>
    z.discriminatedUnion(
      "entity",
      // SAFETY: non-empty array is checked immediately above.
      entities.map((entity) => variants[entity]) as unknown as [T, ...T[]],
    );
  if (mode === "whole") return whole();
  const union = z.lazy(whole);
  const parseWhole = union._zod.parse;
  const parse: typeof parseWhole = (payload, context) => {
    const entity = named.safeParse(payload.value).data?.entity;
    const known = entities.find((candidate) => candidate === entity);
    const variant = known && variants[known];
    return variant
      ? variant._zod.run(payload, context)
      : parseWhole(payload, context);
  };
  union._zod.parse = parse;
  union._zod.run = parse;
  // An enclosing union discriminates by `action` without building a variant.
  union._zod.propValues = {
    action: new Set([action]),
    entity: new Set(entities),
  };
  return union;
}

export function buildCreateCommandSchema<
  const Bindings extends SchemaBindingsRecord,
  const Entities extends readonly (keyof Bindings & string)[],
>(
  bindings: Bindings,
  entities: Entities,
  mode: EntityUnionMode = "byEntity",
): z.ZodType<
  CreateCommandOutput<Bindings, Entities>,
  CreateCommandInput<Bindings, Entities>
> {
  const variantOf = (entity: Entities[number]) => {
    const schema = bindings[entity]?.createInput;
    if (!schema) throw new Error(`${entity}.create is missing.`);
    return z.strictObject({
      action: z.literal("create"),
      entity: z.literal(entity),
      data: schema,
    });
  };
  // SAFETY: every variant correlates `entity` with its own `createInput` schema.
  return entityUnion("create", entities, variantOf, mode) as z.ZodType<
    CreateCommandOutput<Bindings, Entities>,
    CreateCommandInput<Bindings, Entities>
  >;
}

export function buildUpdateCommandSchema<
  const Bindings extends SchemaBindingsRecord,
  const Entities extends readonly (keyof Bindings & ShortcodeEntity)[],
>(
  bindings: Bindings,
  entities: Entities,
  mode: EntityUnionMode = "byEntity",
): z.ZodType<
  UpdateCommandOutput<Bindings, Entities>,
  UpdateCommandInput<Bindings, Entities>
> {
  const variantOf = (entity: Entities[number]) => {
    const schema = bindings[entity]?.updateInput;
    if (!schema) throw new Error(`${entity}.update is missing.`);
    return z.strictObject({
      action: z.literal("update"),
      entity: z.literal(entity),
      id: shortcodeSchema(entity),
      data: schema,
    });
  };
  // SAFETY: every variant correlates `entity`, branded `id`, and its `updateInput` schema.
  return entityUnion("update", entities, variantOf, mode) as z.ZodType<
    UpdateCommandOutput<Bindings, Entities>,
    UpdateCommandInput<Bindings, Entities>
  >;
}

/** The kernel owns the shared 1-500 unique-id bound, so it injects `ids`. */
export function buildBulkUpdateCommandFactory<
  const Bindings extends SchemaBindingsRecord,
  const Entities extends readonly (keyof Bindings & string)[],
>(
  bindings: Bindings,
  entities: Entities,
  mode: EntityUnionMode = "byEntity",
): (
  ids: z.ZodType<string[]>,
) => z.ZodType<
  BulkUpdateCommandOutput<Bindings, Entities>,
  BulkUpdateCommandInput<Bindings, Entities>
> {
  if (entities.length === 0) {
    return () => z.never();
  }
  return (ids: z.ZodType<string[]>) => {
    const variantOf = (entity: Entities[number]) => {
      const schema = bindings[entity]?.bulkUpdateInput;
      if (!schema) throw new Error(`${entity}.bulkUpdate is missing.`);
      return z.object({
        action: z.literal("bulkUpdate"),
        entity: z.literal(entity),
        ids,
        data: schema,
      });
    };
    // SAFETY: every variant correlates `entity` with its own `bulkUpdateInput` schema.
    return entityUnion("bulkUpdate", entities, variantOf, mode) as z.ZodType<
      BulkUpdateCommandOutput<Bindings, Entities>,
      BulkUpdateCommandInput<Bindings, Entities>
    >;
  };
}

type DiscriminableZodSchema<Output, Input> = z.ZodType<Output, Input> & {
  _zod: {
    propValues: z.core.$ZodTypeDiscriminableInternals["propValues"];
  };
};

// SAFETY: generated envelope maps hold runtime z.ZodObject instances behind narrow EnvelopeObjectSchema types.
const runtimeEnvelopeSchemas =
  entityFieldEnvelopeSchemas as unknown as Readonly<
    Record<EnvelopeEntity, Readonly<Record<string, z.ZodObject>>>
  >;

export function buildMutationResultSchema<
  const Spec extends Readonly<{
    action: "create" | "update";
    entities: readonly EnvelopeEntity[];
  }>,
>(
  spec: Spec,
  mode: EntityUnionMode = "byEntity",
): DiscriminableZodSchema<
  MutationResultOutput<Spec["action"], Spec["entities"]>,
  MutationResultInput<Spec["action"], Spec["entities"]>
> {
  const variantOf = (entity: EnvelopeEntity) =>
    z.object({
      action: z.literal(spec.action),
      entity: z.literal(entity),
      item: entityMutationItemFor(entity) as z.ZodType,
      appliedFields: entityMutationAppliedFields,
      sideEffects: mutationSideEffectsSchema,
    });

  // SAFETY: every variant correlates `entity` with `entityMutationItemFor(entity)`.
  return entityUnion(
    spec.action,
    spec.entities,
    variantOf,
    mode,
  ) as unknown as DiscriminableZodSchema<
    MutationResultOutput<Spec["action"], Spec["entities"]>,
    MutationResultInput<Spec["action"], Spec["entities"]>
  >;
}

export function buildGetResultSchema<
  const Spec extends Readonly<{
    projection: "detail" | "mcpDetail";
    entities: readonly EnvelopeEntity[];
  }>,
>(
  spec: Spec,
  mode: EntityUnionMode = "byEntity",
): DiscriminableZodSchema<
  GetResultOutput<Spec["projection"], Spec["entities"]>,
  GetResultInput<Spec["projection"], Spec["entities"]>
> {
  const variantOf = (entity: EnvelopeEntity) =>
    z.object({
      action: z.literal("get"),
      entity: z.literal(entity),
      item: runtimeEnvelopeSchemas[entity][spec.projection]!.nullable(),
    });

  // SAFETY: every variant correlates `entity` with its envelope projection.
  return entityUnion(
    "get",
    spec.entities,
    variantOf,
    mode,
  ) as unknown as DiscriminableZodSchema<
    GetResultOutput<Spec["projection"], Spec["entities"]>,
    GetResultInput<Spec["projection"], Spec["entities"]>
  >;
}

export function buildListResultSchema<
  const Spec extends Readonly<{
    projection: "list" | "mcpList";
    entities: readonly EnvelopeEntity[];
    treeEntities: readonly string[];
  }>,
>(
  spec: Spec,
  mode: EntityUnionMode = "byEntity",
): DiscriminableZodSchema<
  ListResultOutput<Spec["projection"], Spec["entities"], Spec["treeEntities"]>,
  ListResultInput<Spec["projection"], Spec["entities"], Spec["treeEntities"]>
> {
  const trees = new Set(spec.treeEntities);
  const variantOf = (entity: EnvelopeEntity) => {
    const base = runtimeEnvelopeSchemas[entity][spec.projection]!;
    const withTree = trees.has(entity)
      ? base.extend({ childCount: listChildCountSchema })
      : base;
    const row =
      spec.projection === "list" && entity === "product"
        ? withTree.extend({
            groupFold: listGroupFoldSchema,
            groupDiff: listGroupDiffSchema,
          })
        : withTree;
    return z.object({
      action: z.literal("list"),
      entity: z.literal(entity),
      items: z.array(row),
      meta: paginatedMetaSchema,
    });
  };
  // SAFETY: every variant correlates `entity` with its list envelope and tree row extension.
  return entityUnion(
    "list",
    spec.entities,
    variantOf,
    mode,
  ) as unknown as DiscriminableZodSchema<
    ListResultOutput<
      Spec["projection"],
      Spec["entities"],
      Spec["treeEntities"]
    >,
    ListResultInput<Spec["projection"], Spec["entities"], Spec["treeEntities"]>
  >;
}

export function buildMergeResultSchema<
  const Spec extends Readonly<{
    projection: "output" | "mcpOutput";
    entities: readonly EnvelopeEntity[];
  }>,
>(
  spec: Spec,
  mode: EntityUnionMode = "byEntity",
): DiscriminableZodSchema<
  MergeResultOutput<Spec["projection"], Spec["entities"]>,
  MergeResultInput<Spec["projection"], Spec["entities"]>
> {
  const variantOf = (entity: EnvelopeEntity) =>
    z.object({
      action: z.literal("merge"),
      entity: z.literal(entity),
      item: runtimeEnvelopeSchemas[entity][spec.projection]!,
      mergeSummary: z.json(),
      sideEffects: mutationSideEffectsSchema,
    });

  // SAFETY: every variant correlates `entity` with its merge output projection.
  return entityUnion(
    "merge",
    spec.entities,
    variantOf,
    mode,
  ) as unknown as DiscriminableZodSchema<
    MergeResultOutput<Spec["projection"], Spec["entities"]>,
    MergeResultInput<Spec["projection"], Spec["entities"]>
  >;
}
