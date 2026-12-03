import type { Entity } from "@cubby/schemas/entity";
import { generatedEntityListFields } from "@cubby/schemas/entity-list-fields";
import type { ShortcodeType } from "@cubby/shared";
import { z } from "zod";

import {
  urlEnumListParam,
  urlPlainDateParam,
  urlShortcodeListParam,
  urlStringParam,
} from "~/lib/search-params";
import { tableSearchFields } from "~/ui/data-table/table-search";

export const entityFilterUrlKeys = (entity: Entity): readonly string[] =>
  generatedEntityListFields[entity].filterUrlKeys;

// A filter list also accepts the tokens the filter UI writes into it.
const withTokens = <T extends z.ZodType<string>>(
  schema: T,
  tokens: readonly [string, ...string[]],
) => z.union([schema, z.enum(tokens)]);

// `?create=true` opens the capture dialog; a real boolean, not a string.
const createSearchField = z.boolean().optional().catch(undefined);

const enumCatchField = <const Values extends readonly [string, ...string[]]>(
  values: Values,
) => z.enum(values).optional().catch(undefined);

const groupByField = <const Keys extends readonly [string, ...string[]]>(
  keys: Keys,
) =>
  z
    .array(
      z.object({
        key: z.enum(keys),
        level: z.number().int().positive().optional(),
        bucket: z.enum(["day", "week", "month", "quarter", "year"]).optional(),
      }),
    )
    .max(3)
    .optional()
    .catch(undefined);

type SearchFieldSpec =
  | Readonly<{ kind: "string" }>
  | Readonly<{ kind: "plainDate" }>
  | Readonly<{ kind: "booleanFlag" }>
  | Readonly<{
      kind: "shortcodeList";
      entity: ShortcodeType;
      sentinels?: readonly string[];
    }>
  | Readonly<{
      kind: "enumList";
      schema?: z.ZodType<string>;
      options?: readonly [string, ...string[]];
      tokens?: readonly [string, ...string[]];
    }>
  | Readonly<{ kind: "enumCatch"; values: readonly [string, ...string[]] }>
  | Readonly<{ kind: "groupBy"; keys: readonly [string, ...string[]] }>;

type CompiledSearchField<Spec extends SearchFieldSpec> =
  Spec extends Extract<SearchFieldSpec, { kind: "string" }>
    ? typeof urlStringParam
    : Spec extends Extract<SearchFieldSpec, { kind: "plainDate" }>
      ? typeof urlPlainDateParam
      : Spec extends Extract<SearchFieldSpec, { kind: "booleanFlag" }>
        ? typeof createSearchField
        : Spec extends Extract<SearchFieldSpec, { kind: "shortcodeList" }>
          ? ReturnType<typeof urlShortcodeListParam>
          : Spec extends Extract<SearchFieldSpec, { kind: "enumList" }>
            ? ReturnType<typeof urlEnumListParam>
            : Spec extends Extract<SearchFieldSpec, { kind: "enumCatch" }>
              ? ReturnType<typeof enumCatchField<Spec["values"]>>
              : Spec extends Extract<SearchFieldSpec, { kind: "groupBy" }>
                ? ReturnType<typeof groupByField<Spec["keys"]>>
                : never;

type CompiledEntitySearchEntry<
  Fields extends Readonly<Record<string, SearchFieldSpec>>,
> = {
  readonly schema: z.ZodObject<
    {
      [K in keyof Fields]: CompiledSearchField<Fields[K]>;
    } & typeof tableSearchFields
  >;
  readonly defaults: {
    readonly [K in keyof Fields | keyof typeof tableSearchFields]: undefined;
  };
};

type CompiledEntitySearchMap<
  Specs extends Readonly<
    Record<string, Readonly<Record<string, SearchFieldSpec>>>
  >,
> = {
  readonly [E in keyof Specs]: CompiledEntitySearchEntry<Specs[E]>;
};

const compileSearchField = (spec: SearchFieldSpec): z.ZodType => {
  switch (spec.kind) {
    case "string":
      return urlStringParam;
    case "plainDate":
      return urlPlainDateParam;
    case "booleanFlag":
      return createSearchField;
    case "shortcodeList":
      return spec.sentinels && spec.sentinels.length > 0
        ? urlShortcodeListParam(spec.entity, { sentinels: spec.sentinels })
        : urlShortcodeListParam(spec.entity);
    case "enumList": {
      const base =
        spec.schema !== undefined
          ? spec.schema
          : spec.options !== undefined
            ? z.enum(spec.options)
            : null;
      if (base === null) return urlStringParam;
      return urlEnumListParam(
        spec.tokens && spec.tokens.length > 0
          ? withTokens(base, spec.tokens)
          : base,
      );
    }
    case "enumCatch":
      return enumCatchField(spec.values);
    case "groupBy":
      return groupByField(spec.keys);
  }
};

/** Compile data-only generated search specs into per-entity `{ schema, defaults }`. */
export function compileEntitySearchMap<
  const Specs extends Readonly<
    Record<string, Readonly<Record<string, SearchFieldSpec>>>
  >,
>(specs: Specs): CompiledEntitySearchMap<Specs> {
  const out: Record<
    string,
    { schema: z.ZodObject; defaults: Record<string, undefined> }
  > = {};
  for (const [entity, fields] of Object.entries(specs)) {
    const shape: Record<string, z.ZodType> = {};
    for (const [key, spec] of Object.entries(fields)) {
      shape[key] = compileSearchField(spec);
    }
    const fullShape = { ...shape, ...tableSearchFields };
    const defaults: Record<string, undefined> = {};
    for (const key of Object.keys(fullShape)) {
      defaults[key] = undefined;
    }
    out[entity] = { schema: z.object(fullShape), defaults };
  }
  // SAFETY: every entity's `schema` and `defaults` match its literal spec keys plus `tableSearchFields`.
  return out as unknown as CompiledEntitySearchMap<Specs>;
}
