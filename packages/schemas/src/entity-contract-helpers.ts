import { z } from "zod";

import {
  auditDateFilterFields,
  dateRangeFields,
  numericRangeFields,
} from "./base-entity";
import type { ShortcodeEntity } from "./entity-manifest";
import { FILTER_NONE } from "./filter-sentinel-fields";
import { shortcodeSchema } from "./identifier-fields";
import {
  entityFilterList,
  oneOrMany,
  partyFilter,
  presenceFilter,
  tokenFilterList,
} from "./pagination";
import type { ParseableSchema } from "./parseable-schema";

export type SchemaOutput<S extends ParseableSchema> = z.output<S>;

export const objectSchema = <const Shape extends z.ZodRawShape>(
  shape: Shape,
): z.ZodObject<Shape> => z.object(shape);

export const compileUpdateInputSchema = <
  const E extends ShortcodeEntity,
  const Data extends z.ZodType,
>(
  entity: E,
  data: Data,
) =>
  z.object({
    id: shortcodeSchema(entity),
    data,
  });

type RelatedFilterFieldSpec =
  | Readonly<{
      kind: "relatedId";
      target: ShortcodeEntity;
      currentMember?: true;
    }>
  | Readonly<{ kind: "relatedPresence" }>
  | Readonly<{ kind: "relatedSearch" }>;

const relatedPresenceSchema = () => z.enum(["has", "none"]).optional();
const relatedSearchSchema = () => z.string().optional();

type PartyFilterOf<S> = S extends z.ZodTypeAny
  ? ReturnType<typeof partyFilter<S>>
  : never;

type RelatedIdValueSchema<
  Spec extends Extract<RelatedFilterFieldSpec, { kind: "relatedId" }>,
> = Spec["currentMember"] extends true
  ? PartyFilterOf<ReturnType<typeof shortcodeSchema<Spec["target"]>>>
  : ReturnType<typeof shortcodeSchema<Spec["target"]>>;

type CompiledRelatedFilterField<Spec extends RelatedFilterFieldSpec> =
  Spec extends Extract<RelatedFilterFieldSpec, { kind: "relatedId" }>
    ? z.ZodOptional<
        z.ZodUnion<
          [RelatedIdValueSchema<Spec>, z.ZodArray<RelatedIdValueSchema<Spec>>]
        >
      >
    : Spec extends Extract<RelatedFilterFieldSpec, { kind: "relatedPresence" }>
      ? ReturnType<typeof relatedPresenceSchema>
      : Spec extends Extract<RelatedFilterFieldSpec, { kind: "relatedSearch" }>
        ? ReturnType<typeof relatedSearchSchema>
        : never;

type CompiledRelatedFilterFieldsByEntity<
  Specs extends Readonly<
    Record<string, Readonly<Record<string, RelatedFilterFieldSpec>>>
  >,
> = {
  readonly [E in keyof Specs]: {
    readonly [K in keyof Specs[E]]: CompiledRelatedFilterField<Specs[E][K]>;
  };
};

/** Build every entity's related-view filter field schemas from data-only specs. */
export function compileRelatedFilterFields<
  const Specs extends Readonly<
    Record<string, Readonly<Record<string, RelatedFilterFieldSpec>>>
  >,
>(specs: Specs): CompiledRelatedFilterFieldsByEntity<Specs> {
  const byEntity: Record<string, Record<string, z.ZodType>> = {};
  for (const [entity, fields] of Object.entries(specs)) {
    const out: Record<string, z.ZodType> = {};
    for (const [key, spec] of Object.entries(fields)) {
      switch (spec.kind) {
        case "relatedId": {
          const id = shortcodeSchema(spec.target);
          const value = spec.currentMember ? partyFilter(id) : id;
          out[key] = z.union([value, z.array(value)]).optional();
          break;
        }
        case "relatedPresence": {
          out[key] = relatedPresenceSchema();
          break;
        }
        case "relatedSearch": {
          out[key] = relatedSearchSchema();
          break;
        }
      }
    }
    byEntity[entity] = out;
  }
  // SAFETY: every entity and field key matches `CompiledRelatedFilterFieldsByEntity<Specs>`.
  return byEntity as CompiledRelatedFilterFieldsByEntity<Specs>;
}

export const mergeFilterFields = <
  const A extends z.ZodRawShape,
  const B extends z.ZodRawShape,
>(
  related: A,
  derived: B,
): A & B => ({ ...related, ...derived });

export const mergeAuditFilterFields = <
  const A extends z.ZodRawShape,
  const B extends z.ZodRawShape,
>(
  related: A,
  derived: B,
): typeof auditDateFilterFields & A & B => ({
  ...auditDateFilterFields,
  ...related,
  ...derived,
});

// Generated filters share validators. Apply field-specific descriptions only
// after lookup so different fields keep their own published help.
const booleanFilter = z.boolean().optional();
const matchFilter = z
  .enum(["any", "all"])
  .optional()
  .describe("all: every picked value");

const enumOf = <const Values extends readonly [string, ...string[]]>(
  values: Values,
) => z.enum(values);

const dateBoundSchema = dateRangeFields("d").dFrom;
const idFilters = new Map<ShortcodeEntity, z.ZodType>();

export type DerivedFilterFieldSpec =
  | Readonly<{
      kind: "text";
      readKey?: string;
      schema?: z.ZodType;
      description?: string;
    }>
  | Readonly<{ kind: "boolean"; description?: string }>
  | Readonly<{ kind: "presence"; description?: string }>
  | Readonly<{ kind: "match" }>
  | Readonly<{
      kind: "multiselect";
      readKey?: string;
      schema?: z.ZodType;
      options?: readonly [string, ...string[]];
      noValue?: boolean;
      description?: string;
    }>
  | Readonly<{
      kind: "idMulti";
      target: ShortcodeEntity;
      tokens?: readonly [string, ...string[]];
      description?: string;
    }>
  | Readonly<{ kind: "dateBound"; description?: string }>
  | Readonly<{
      kind: "numericBound";
      int?: boolean;
      nonnegative?: boolean;
      description?: string;
    }>;

type ReadMap = Readonly<Record<string, z.ZodType>>;

type ResolvedBaseSchema<
  Read extends ReadMap,
  Spec extends {
    readKey?: string;
    schema?: z.ZodType;
    options?: readonly [string, ...string[]];
  },
> = Spec["readKey"] extends keyof Read
  ? Read[Spec["readKey"]]
  : Spec["schema"] extends z.ZodType
    ? Spec["schema"]
    : Spec["options"] extends readonly [string, ...string[]]
      ? ReturnType<typeof enumOf<Spec["options"]>>
      : z.ZodString;

type NonNullFilterSchema<S> =
  S extends z.ZodNullable<infer Inner> ? NonNullFilterSchema<Inner> : S;

type CompiledMultiselectValue<
  Read extends ReadMap,
  Spec extends Extract<DerivedFilterFieldSpec, { kind: "multiselect" }>,
> = Spec["noValue"] extends true
  ? z.ZodUnion<
      [
        NonNullFilterSchema<ResolvedBaseSchema<Read, Spec>>,
        z.ZodLiteral<typeof FILTER_NONE>,
      ]
    >
  : NonNullFilterSchema<ResolvedBaseSchema<Read, Spec>>;

type OneOrManyOf<S> = S extends z.ZodTypeAny
  ? ReturnType<typeof oneOrMany<S>>
  : never;

type EntityFilterListOf<S> = S extends z.ZodTypeAny
  ? ReturnType<typeof entityFilterList<S>>
  : never;

type TokenFilterListOf<S> = S extends z.ZodTypeAny
  ? ReturnType<typeof tokenFilterList<S>>
  : never;

type CompiledDerivedFilterField<
  Read extends ReadMap,
  Spec extends DerivedFilterFieldSpec,
> =
  Spec extends Extract<DerivedFilterFieldSpec, { kind: "text" }>
    ? z.ZodOptional<ResolvedBaseSchema<Read, Spec>>
    : Spec extends Extract<DerivedFilterFieldSpec, { kind: "boolean" }>
      ? z.ZodOptional<z.ZodBoolean>
      : Spec extends Extract<DerivedFilterFieldSpec, { kind: "presence" }>
        ? typeof presenceFilter
        : Spec extends Extract<DerivedFilterFieldSpec, { kind: "match" }>
          ? typeof matchFilter
          : Spec extends Extract<
                DerivedFilterFieldSpec,
                { kind: "multiselect" }
              >
            ? z.ZodOptional<OneOrManyOf<CompiledMultiselectValue<Read, Spec>>>
            : Spec extends Extract<DerivedFilterFieldSpec, { kind: "idMulti" }>
              ? Spec["tokens"] extends readonly [string, ...string[]]
                ? z.ZodOptional<
                    TokenFilterListOf<
                      ReturnType<typeof shortcodeSchema<Spec["target"]>>
                    >
                  >
                : z.ZodOptional<
                    EntityFilterListOf<
                      ReturnType<typeof shortcodeSchema<Spec["target"]>>
                    >
                  >
              : Spec extends Extract<
                    DerivedFilterFieldSpec,
                    { kind: "dateBound" }
                  >
                ? typeof dateBoundSchema
                : Spec extends Extract<
                      DerivedFilterFieldSpec,
                      { kind: "numericBound" }
                    >
                  ? z.ZodOptional<z.ZodNumber>
                  : never;

type CompiledDerivedFilterFields<
  Read extends ReadMap,
  Specs extends Readonly<Record<string, DerivedFilterFieldSpec>>,
> = {
  readonly [K in keyof Specs]: CompiledDerivedFilterField<Read, Specs[K]>;
};

const withDescription = <T extends z.ZodType>(
  schema: T,
  description: string | undefined,
): T => (description === undefined ? schema : schema.describe(description));

/** Build an entity's derived filter field map from data-only generated specs. */
export function compileDerivedFilterFields<
  const FieldSchemas extends Readonly<{ read: ReadMap }>,
  const Specs extends Readonly<Record<string, DerivedFilterFieldSpec>>,
>(
  fieldSchemas: FieldSchemas,
  specs: Specs,
): CompiledDerivedFilterFields<FieldSchemas["read"], Specs> {
  const out: Record<string, z.ZodType> = {};
  for (const [key, spec] of Object.entries(specs)) {
    switch (spec.kind) {
      case "text": {
        const base =
          spec.readKey !== undefined
            ? fieldSchemas.read[spec.readKey]!
            : (spec.schema ?? z.string());
        out[key] = withDescription(base.optional(), spec.description);
        break;
      }
      case "boolean": {
        out[key] = withDescription(booleanFilter, spec.description);
        break;
      }
      case "presence": {
        out[key] = withDescription(presenceFilter, spec.description);
        break;
      }
      case "match": {
        out[key] = matchFilter;
        break;
      }
      case "multiselect": {
        let base =
          spec.readKey !== undefined
            ? fieldSchemas.read[spec.readKey]!
            : spec.schema !== undefined
              ? spec.schema
              : spec.options !== undefined
                ? z.enum(spec.options)
                : z.string();
        while (base instanceof z.ZodNullable) base = base.unwrap() as z.ZodType;
        const value = spec.noValue ? base.or(z.literal(FILTER_NONE)) : base;
        out[key] = withDescription(
          oneOrMany(value).optional(),
          spec.description,
        );
        break;
      }
      case "idMulti": {
        if (spec.tokens?.length) {
          out[key] = withDescription(
            tokenFilterList(
              shortcodeSchema(spec.target),
              spec.tokens,
            ).optional(),
            spec.description,
          );
          break;
        }
        let filter = idFilters.get(spec.target);
        if (!filter) {
          filter = entityFilterList(shortcodeSchema(spec.target)).optional();
          idFilters.set(spec.target, filter);
        }
        out[key] = withDescription(filter, spec.description);
        break;
      }
      case "dateBound": {
        out[key] = withDescription(dateBoundSchema, spec.description);
        break;
      }
      case "numericBound": {
        const range = numericRangeFields("n", {
          ...(spec.int ? { int: true } : {}),
          ...(spec.nonnegative ? { nonnegative: true } : {}),
        });
        out[key] = withDescription(range.nMin, spec.description);
        break;
      }
    }
  }
  // SAFETY: every entry is compiled per-variant matching `CompiledDerivedFilterField`.
  return out as CompiledDerivedFilterFields<FieldSchemas["read"], Specs>;
}
