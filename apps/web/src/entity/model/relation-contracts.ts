import { relationMutationOut } from "@cubby/schemas/common";
import type { ShortcodeEntity } from "@cubby/schemas/entity-manifest";
import { shortcodeSchema } from "@cubby/schemas/identifiers";
import type { ParseableSchema } from "@cubby/schemas/parseable-schema";
import { z } from "zod";

export type SchemaOutput<S extends z.ZodType> = z.output<S>;

export type RelationMutationSpec = Readonly<{
  entity: ShortcodeEntity;
  relation: string;
  target: ShortcodeEntity;
  itemSchema: z.ZodObject;
}>;

const actionSchema = () => z.enum(["attach", "detach"]);

type ExtendedItemSchema<Spec extends RelationMutationSpec> = z.ZodObject<
  Spec["itemSchema"]["shape"] & {
    id: ReturnType<typeof shortcodeSchema<Spec["target"]>>;
  }
>;

type RelationCommandVariant<Spec extends RelationMutationSpec> = z.ZodObject<{
  action: ReturnType<typeof actionSchema>;
  entity: z.ZodLiteral<Spec["entity"]>;
  relation: z.ZodLiteral<Spec["relation"]>;
  id: ReturnType<typeof shortcodeSchema<Spec["entity"]>>;
  items: z.ZodArray<ExtendedItemSchema<Spec>>;
}>;

type RelationResultVariant<Spec extends RelationMutationSpec> = z.ZodObject<{
  action: ReturnType<typeof actionSchema>;
  entity: z.ZodLiteral<Spec["entity"]>;
  relation: z.ZodLiteral<Spec["relation"]>;
  result: typeof relationMutationOut;
}>;

type UnionOrNever<Schemas extends readonly ParseableSchema[]> =
  Schemas extends readonly []
    ? z.ZodNever
    : Schemas extends readonly [ParseableSchema, ...ParseableSchema[]]
      ? z.ZodUnion<Schemas>
      : never;

type CompiledRelationCommand<Specs extends readonly RelationMutationSpec[]> =
  UnionOrNever<{
    [K in keyof Specs]: Specs[K] extends RelationMutationSpec
      ? RelationCommandVariant<Specs[K]>
      : never;
  }>;

type CompiledRelationResult<Specs extends readonly RelationMutationSpec[]> =
  UnionOrNever<{
    [K in keyof Specs]: Specs[K] extends RelationMutationSpec
      ? RelationResultVariant<Specs[K]>
      : never;
  }>;

const toUnion = (schemas: readonly ParseableSchema[]): ParseableSchema => {
  if (schemas.length === 0) return z.never();
  if (schemas.length === 1) return schemas[0]!;
  // SAFETY: length >= 2 is checked by the two guards above.
  return z.union(
    schemas as [ParseableSchema, ParseableSchema, ...ParseableSchema[]],
  );
};

export function compileRelationCommandSchema<
  const Specs extends readonly RelationMutationSpec[],
>(specs: Specs): CompiledRelationCommand<Specs> {
  if (specs.length === 0) {
    // SAFETY: empty roster returns `z.never()`.
    return z.never() as CompiledRelationCommand<Specs>;
  }
  const variants = specs.map(({ entity, relation, target, itemSchema }) =>
    z
      .object({
        action: actionSchema(),
        entity: z.literal(entity),
        relation: z.literal(relation),
        id: shortcodeSchema(entity),
        items: z
          .array(itemSchema.extend({ id: shortcodeSchema(target) }))
          .min(1)
          .max(500),
      })
      .strict(),
  );
  // SAFETY: every variant preserves its literal `entity`, `relation`, `target`, and `itemSchema`.
  return z.union(
    variants as unknown as [ParseableSchema, ...ParseableSchema[]],
  ) as unknown as CompiledRelationCommand<Specs>;
}

export function compileRelationResultSchema<
  const Specs extends readonly RelationMutationSpec[],
>(specs: Specs): CompiledRelationResult<Specs> {
  if (specs.length === 0) {
    // SAFETY: empty roster returns `z.never()`.
    return z.never() as CompiledRelationResult<Specs>;
  }
  const variants = specs.map(({ entity, relation }) =>
    z.object({
      action: actionSchema(),
      entity: z.literal(entity),
      relation: z.literal(relation),
      result: relationMutationOut,
    }),
  );
  // SAFETY: every variant preserves its literal `entity` and `relation`.
  return z.union(
    variants as unknown as [ParseableSchema, ...ParseableSchema[]],
  ) as unknown as CompiledRelationResult<Specs>;
}

type UnionOrSingle<Schemas extends readonly ParseableSchema[]> =
  Schemas extends readonly []
    ? z.ZodNever
    : Schemas extends readonly [infer Only extends ParseableSchema]
      ? Only
      : z.ZodUnion<Schemas>;

const buildEnum = <const Values extends readonly [string, ...string[]]>(
  values: Values,
) => z.enum(values);

type McpPreviewItemSpec = Readonly<{
  target: ShortcodeEntity;
  itemSchema: z.ZodObject;
}>;

type McpPreviewMeta = Readonly<{
  entities: readonly ShortcodeEntity[];
  relations: readonly string[];
  itemSpecs: readonly McpPreviewItemSpec[];
}>;

type ExtendedPreviewItemSchema<Spec extends McpPreviewItemSpec> = z.ZodObject<
  Spec["itemSchema"]["shape"] & {
    id: ReturnType<typeof shortcodeSchema<Spec["target"]>>;
  }
>;

type MapShortcodeSchemas<Entities extends readonly ShortcodeEntity[]> = {
  [K in keyof Entities]: Entities[K] extends ShortcodeEntity
    ? ReturnType<typeof shortcodeSchema<Entities[K]>>
    : never;
};

type MapPreviewItemSchemas<Specs extends readonly McpPreviewItemSpec[]> = {
  [K in keyof Specs]: Specs[K] extends McpPreviewItemSpec
    ? ExtendedPreviewItemSchema<Specs[K]>
    : never;
};

type CompiledMcpPreviewInput<Meta extends McpPreviewMeta> =
  Meta["entities"] extends readonly [ShortcodeEntity, ...ShortcodeEntity[]]
    ? Meta["relations"] extends readonly [string, ...string[]]
      ? z.ZodObject<{
          action: ReturnType<typeof actionSchema>;
          entity: ReturnType<typeof buildEnum<Meta["entities"]>>;
          relation: ReturnType<typeof buildEnum<Meta["relations"]>>;
          id: UnionOrSingle<MapShortcodeSchemas<Meta["entities"]>>;
          items: z.ZodArray<
            UnionOrSingle<MapPreviewItemSchemas<Meta["itemSpecs"]>>
          >;
        }>
      : z.ZodNever
    : z.ZodNever;

export function compileMcpRelationPreviewInputSchema<
  const Meta extends McpPreviewMeta,
>(meta: Meta, mcpCommandSchema: z.ZodType): CompiledMcpPreviewInput<Meta> {
  if (meta.itemSpecs.length === 0) {
    // SAFETY: empty roster returns `z.never()`.
    return z.never() as CompiledMcpPreviewInput<Meta>;
  }
  // SAFETY: `meta.itemSpecs.length > 0` implies non-empty entity and relation rosters.
  const entities = meta.entities as readonly [
    ShortcodeEntity,
    ...ShortcodeEntity[],
  ];
  // SAFETY: non-empty relation roster corresponds to `meta.itemSpecs.length > 0`.
  const relations = meta.relations as readonly [string, ...string[]];
  const parentIdSchemas = entities.map((entity) => shortcodeSchema(entity));
  const itemSchemas = meta.itemSpecs.map(({ itemSchema, target }) =>
    itemSchema.extend({ id: shortcodeSchema(target) }),
  );
  const schema = z
    .object({
      action: actionSchema(),
      entity: z.enum(entities),
      relation: z.enum(relations),
      id: toUnion(parentIdSchemas),
      items: z.array(toUnion(itemSchemas)).min(1).max(500),
    })
    .strict()
    .superRefine((input, ctx) => {
      const result = mcpCommandSchema.safeParse(input);
      if (!result.success) {
        for (const issue of result.error.issues) {
          ctx.addIssue({
            code: "custom",
            path: issue.path,
            message: issue.message,
          });
        }
      }
    });
  // SAFETY: superRefine preserves the exact input/output object type.
  return schema as unknown as CompiledMcpPreviewInput<Meta>;
}

/** Resolve generated relation target metadata from a data-only `entity:relation -> target` map. */
export function createGeneratedEntityRelationTarget(
  targets: Readonly<Record<string, ShortcodeEntity>>,
): (command: { entity: string; relation: string }) => ShortcodeEntity {
  return (command) => {
    const target = targets[`${command.entity}:${command.relation}`];
    if (target === undefined) {
      throw new Error(
        `Unsupported relation ${command.entity}:${command.relation}`,
      );
    }
    return target;
  };
}

export const generatedEntityRelationItemIds = (command: {
  readonly items: readonly { readonly id: string }[];
}): string[] => command.items.map((item) => item.id);
