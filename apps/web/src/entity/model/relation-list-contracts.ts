import { entityRelationPageInputSchema as relationPageInput } from "@cubby/schemas/common";
import type { ShortcodeEntity } from "@cubby/schemas/entity-manifest";
import {
  anyShortcodeSchema,
  shortcodeSchema,
} from "@cubby/schemas/identifiers";
import type { ParseableSchema } from "@cubby/schemas/parseable-schema";
import { z } from "zod";

export type SchemaOutput<S extends z.ZodType> = z.output<S>;

export type RelationListSpec = Readonly<{
  entity: ShortcodeEntity;
  relation: string;
  rowSchema: ParseableSchema;
}>;

type RelationListCommandVariant<Spec extends RelationListSpec> = z.ZodObject<
  {
    action: z.ZodLiteral<"listRelation">;
    entity: z.ZodLiteral<Spec["entity"]>;
    relation: z.ZodLiteral<Spec["relation"]>;
    id: ReturnType<typeof shortcodeSchema<Spec["entity"]>>;
  } & typeof relationPageInput.shape
>;

type RelationListResultVariant<Spec extends RelationListSpec> = z.ZodObject<{
  action: z.ZodLiteral<"listRelation">;
  entity: z.ZodLiteral<Spec["entity"]>;
  relation: z.ZodLiteral<Spec["relation"]>;
  id: ReturnType<typeof shortcodeSchema<Spec["entity"]>>;
  items: z.ZodArray<Spec["rowSchema"]>;
  totalCount: z.ZodNumber;
}>;

type UnionOrSingle<Schemas extends readonly ParseableSchema[]> =
  Schemas extends readonly []
    ? z.ZodNever
    : Schemas extends readonly [infer Only extends ParseableSchema]
      ? Only
      : z.ZodUnion<Schemas>;

type CompiledRelationListCommand<Specs extends readonly RelationListSpec[]> =
  UnionOrSingle<{
    [K in keyof Specs]: Specs[K] extends RelationListSpec
      ? RelationListCommandVariant<Specs[K]>
      : never;
  }>;

type CompiledRelationListResult<Specs extends readonly RelationListSpec[]> =
  UnionOrSingle<{
    [K in keyof Specs]: Specs[K] extends RelationListSpec
      ? RelationListResultVariant<Specs[K]>
      : never;
  }>;

const combineSchemas = (
  schemas: readonly ParseableSchema[],
): ParseableSchema => {
  if (schemas.length === 0) return z.never();
  if (schemas.length === 1) return schemas[0]!;
  // SAFETY: length >= 2 is checked by the two guards above.
  return z.union(
    schemas as [ParseableSchema, ParseableSchema, ...ParseableSchema[]],
  );
};

export function compileRelationListCommandSchema<
  const Specs extends readonly RelationListSpec[],
>(specs: Specs): CompiledRelationListCommand<Specs> {
  const variants = specs.map(({ entity, relation }) =>
    z
      .object({
        action: z.literal("listRelation"),
        entity: z.literal(entity),
        relation: z.literal(relation),
        id: shortcodeSchema(entity),
        ...relationPageInput.shape,
      })
      .strict(),
  );
  // SAFETY: every variant preserves its literal `entity` and `relation`.
  return combineSchemas(
    variants,
  ) as unknown as CompiledRelationListCommand<Specs>;
}

export function compileRelationListResultSchema<
  const Specs extends readonly RelationListSpec[],
>(specs: Specs): CompiledRelationListResult<Specs> {
  const variants = specs.map(({ entity, relation, rowSchema }) =>
    z.object({
      action: z.literal("listRelation"),
      entity: z.literal(entity),
      relation: z.literal(relation),
      id: shortcodeSchema(entity),
      items: z.array(rowSchema),
      totalCount: z.number().int().nonnegative(),
    }),
  );
  // SAFETY: every variant preserves its literal `entity`, `relation`, and `rowSchema`.
  return combineSchemas(
    variants,
  ) as unknown as CompiledRelationListResult<Specs>;
}

type EnumTuple<T extends readonly string[]> = T extends readonly [
  string,
  ...string[],
]
  ? T
  : never;

type RelationListMeta = Readonly<{
  entities: readonly ShortcodeEntity[];
  relations: readonly string[];
}>;

const buildEnum = <const Values extends readonly [string, ...string[]]>(
  values: Values,
) => z.enum(values);

type CompiledRelationListInput<Meta extends RelationListMeta> =
  Meta["entities"] extends readonly [ShortcodeEntity, ...ShortcodeEntity[]]
    ? Meta["relations"] extends readonly [string, ...string[]]
      ? z.ZodObject<
          {
            entity: ReturnType<typeof buildEnum<EnumTuple<Meta["entities"]>>>;
            relation: ReturnType<
              typeof buildEnum<EnumTuple<Meta["relations"]>>
            >;
            id: ReturnType<typeof anyShortcodeSchema<Meta["entities"][number]>>;
          } & typeof relationPageInput.shape
        >
      : z.ZodNever
    : z.ZodNever;

export function compileRelationListInputSchema<
  const Meta extends RelationListMeta,
>(meta: Meta, commandSchema: z.ZodType): CompiledRelationListInput<Meta> {
  if (meta.entities.length === 0 || meta.relations.length === 0) {
    // SAFETY: empty roster returns `z.never()`.
    return z.never() as CompiledRelationListInput<Meta>;
  }
  // SAFETY: both lengths are verified non-empty immediately above.
  const entities = meta.entities as readonly [
    ShortcodeEntity,
    ...ShortcodeEntity[],
  ];
  // SAFETY: non-empty `meta.relations` is verified above.
  const relations = meta.relations as readonly [string, ...string[]];
  const schema = z
    .object({
      entity: z.enum(entities),
      relation: z.enum(relations),
      id: anyShortcodeSchema(entities),
      ...relationPageInput.shape,
    })
    .strict()
    .superRefine((input, ctx) => {
      const result = commandSchema.safeParse({
        action: "listRelation",
        ...input,
      });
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
  return schema as unknown as CompiledRelationListInput<Meta>;
}

type CompiledRelationListOutput<
  Meta extends RelationListMeta,
  RowSchemas extends readonly ParseableSchema[],
> = Meta["entities"] extends readonly [ShortcodeEntity, ...ShortcodeEntity[]]
  ? Meta["relations"] extends readonly [string, ...string[]]
    ? z.ZodObject<{
        entity: ReturnType<typeof buildEnum<EnumTuple<Meta["entities"]>>>;
        relation: ReturnType<typeof buildEnum<EnumTuple<Meta["relations"]>>>;
        id: z.ZodString;
        items: UnionOrSingle<{
          [K in keyof RowSchemas]: RowSchemas[K] extends ParseableSchema
            ? z.ZodArray<RowSchemas[K]>
            : never;
        }>;
        totalCount: z.ZodNumber;
      }>
    : z.ZodNever
  : z.ZodNever;

export function compileRelationListOutputSchema<
  const Meta extends RelationListMeta,
  const RowSchemas extends readonly ParseableSchema[],
>(
  meta: Meta,
  rowSchemas: RowSchemas,
): CompiledRelationListOutput<Meta, RowSchemas> {
  if (meta.entities.length === 0 || meta.relations.length === 0) {
    // SAFETY: empty roster returns `z.never()`.
    return z.never() as CompiledRelationListOutput<Meta, RowSchemas>;
  }
  // SAFETY: both lengths are verified non-empty immediately above.
  const entities = meta.entities as readonly [
    ShortcodeEntity,
    ...ShortcodeEntity[],
  ];
  // SAFETY: non-empty `meta.relations` is verified above.
  const relations = meta.relations as readonly [string, ...string[]];
  const items = combineSchemas(rowSchemas.map((row) => z.array(row)));
  const schema = z.object({
    entity: z.enum(entities),
    relation: z.enum(relations),
    id: z.string(),
    items,
    totalCount: z.number().int().nonnegative(),
  });
  // SAFETY: every property matches `CompiledRelationListOutput<Meta, RowSchemas>`.
  return schema as unknown as CompiledRelationListOutput<Meta, RowSchemas>;
}
