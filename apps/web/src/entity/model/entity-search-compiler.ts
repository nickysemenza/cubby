import type { ShortcodeType } from "@cubby/shared";
import { z } from "zod";

import {
  urlEnumListParam,
  urlPlainDateParam,
  urlShortcodeListParam,
  urlStringParam,
} from "~/lib/search-params";
import { tableSearchFields } from "~/ui/data-ink/table/table-search";

// Route search schemas are evaluated eagerly by the route tree, so this module
// and everything it imports land in the app entry. Keep it Zod-only and lazy:
// no generated entity metadata (list fields, filter manifests, components),
// and compile each entity's Zod object only when its route validates or reads
// `.schema`.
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

/**
 * Standard Schema wrapper that defers building a Zod schema until the first
 * validation call while preserving separate `input` (for `<Link search>`) and
 * `output` (for `useSearch()`) types for TanStack Router.
 */
export type LazySearchSchema<TSchema extends z.ZodType> = {
  readonly "~standard": Omit<
    z.ZodType<z.output<TSchema>, z.input<TSchema>>["~standard"],
    "jsonSchema"
  >;
};

export function lazySearchSchema<TSchema extends z.ZodType>(
  build: () => TSchema,
): LazySearchSchema<TSchema> {
  let cached: TSchema | undefined;
  return {
    "~standard": {
      version: 1,
      vendor: "zod",
      validate: (value) => (cached ??= build())["~standard"].validate(value),
    },
  };
}

/**
 * Compact wire format emitted by `generator/entities/render/search.ts`:
 * - `"s"`: `urlStringParam`
 * - `"d"`: `urlPlainDateParam`
 * - `"b"`: boolean `?create=true` flag
 * - `["i", entity, sentinels?]`: `urlShortcodeListParam`
 * - `["e", schemaOrOptions, tokens?]`: `urlEnumListParam`
 * - `["c", values]`: `enumCatchField`
 * - `["g", keys]`: `groupByField`
 */
type SearchFieldSpec =
  | "s"
  | "d"
  | "b"
  | readonly ["i", ShortcodeType]
  | readonly ["i", ShortcodeType, readonly string[]]
  | readonly ["e", z.ZodType<string> | readonly [string, ...string[]]]
  | readonly [
      "e",
      z.ZodType<string> | readonly [string, ...string[]],
      readonly [string, ...string[]],
    ]
  | readonly ["c", readonly [string, ...string[]]]
  | readonly ["g", readonly [string, ...string[]]];

type CompiledSearchField<Spec extends SearchFieldSpec> = Spec extends "s"
  ? typeof urlStringParam
  : Spec extends "d"
    ? typeof urlPlainDateParam
    : Spec extends "b"
      ? typeof createSearchField
      : Spec extends readonly ["i", ShortcodeType, ...unknown[]]
        ? ReturnType<typeof urlShortcodeListParam>
        : Spec extends readonly ["e", unknown, ...unknown[]]
          ? ReturnType<typeof urlEnumListParam>
          : Spec extends readonly [
                "c",
                infer Values extends readonly [string, ...string[]],
              ]
            ? ReturnType<typeof enumCatchField<Values>>
            : Spec extends readonly [
                  "g",
                  infer Keys extends readonly [string, ...string[]],
                ]
              ? ReturnType<typeof groupByField<Keys>>
              : never;

type CompiledEntitySearchSchema<
  Fields extends Readonly<Record<string, SearchFieldSpec>>,
> = z.ZodObject<
  {
    [K in keyof Fields]: CompiledSearchField<Fields[K]>;
  } & typeof tableSearchFields
>;

type CompiledEntitySearchEntry<
  Fields extends Readonly<Record<string, SearchFieldSpec>>,
> = {
  readonly schema: CompiledEntitySearchSchema<Fields>;
  readonly validate: LazySearchSchema<CompiledEntitySearchSchema<Fields>>;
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

const isEnumOptions = (
  source: z.ZodType<string> | readonly [string, ...string[]],
): source is readonly [string, ...string[]] => Array.isArray(source);

const compileSearchField = (spec: SearchFieldSpec): z.ZodType => {
  if (spec === "s") return urlStringParam;
  if (spec === "d") return urlPlainDateParam;
  if (spec === "b") return createSearchField;
  switch (spec[0]) {
    case "i": {
      const sentinels = spec[2];
      return Array.isArray(sentinels) && sentinels.length > 0
        ? urlShortcodeListParam(spec[1], { sentinels })
        : urlShortcodeListParam(spec[1]);
    }
    case "e": {
      const source = spec[1];
      const base = isEnumOptions(source) ? z.enum(source) : source;
      const tokens = spec[2];
      return tokens && tokens.length > 0
        ? urlEnumListParam(withTokens(base, tokens))
        : urlEnumListParam(base);
    }
    case "c":
      return enumCatchField(spec[1]);
    case "g":
      return groupByField(spec[1]);
  }
};

const tableSearchKeys = Object.keys(tableSearchFields);

function createLazyEntitySearchEntry(
  fields: Readonly<Record<string, SearchFieldSpec>>,
) {
  let compiled: z.ZodObject | undefined;
  const defaults: Record<string, undefined> = {};
  for (const key of Object.keys(fields)) defaults[key] = undefined;
  for (const key of tableSearchKeys) defaults[key] = undefined;
  const getSchema = () => {
    if (compiled !== undefined) return compiled;
    const shape: Record<string, z.ZodType> = {};
    for (const [key, spec] of Object.entries(fields)) {
      shape[key] = compileSearchField(spec);
    }
    compiled = z.object({ ...shape, ...tableSearchFields });
    return compiled;
  };
  return {
    get schema() {
      return getSchema();
    },
    validate: lazySearchSchema(getSchema),
    defaults,
  };
}

/**
 * Compile data-only generated search specs into per-entity `{ schema, validate, defaults }`.
 * Schemas compile lazily on first `validate` or `.schema` read so boot never builds
 * 30+ unused Zod objects.
 */
export function compileEntitySearchMap<
  const Specs extends Readonly<
    Record<string, Readonly<Record<string, SearchFieldSpec>>>
  >,
>(specs: Specs): CompiledEntitySearchMap<Specs> {
  const out: Record<
    string,
    ReturnType<typeof createLazyEntitySearchEntry>
  > = {};
  for (const [entity, fields] of Object.entries(specs)) {
    out[entity] = createLazyEntitySearchEntry(fields);
  }
  // SAFETY: every entity's `schema`, `validate`, and `defaults` match its literal spec keys plus `tableSearchFields`.
  return out as unknown as CompiledEntitySearchMap<Specs>;
}
