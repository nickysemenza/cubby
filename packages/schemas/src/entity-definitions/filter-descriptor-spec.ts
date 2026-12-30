import { FILTER_KINDS } from "@cubby/schemas/entity-definitions/definition-constants";
import type {
  FilterKind,
  FilterPatch,
  FilterSpecCore,
} from "@cubby/schemas/entity-definitions/list-filters";

/**
 * The declaration facets a filter's wire semantics read. Generated browser
 * metadata and the server's inspector metadata both carry them; only the
 * brand and named expand rule differ, so callers supply those.
 */
export interface FilterDescriptorFacets {
  readonly columnId: string;
  readonly field: string | null;
  readonly urlKey: string;
  readonly kind: string;
  readonly options: readonly Readonly<Record<string, unknown>>[] | null;
  readonly range: Readonly<{
    kind: "number" | "date";
    int: boolean;
    nonnegative: boolean;
    describe: Readonly<{ lower: string; upper: string }> | null;
  }> | null;
  readonly nullable: Readonly<{ field: string; label: string }> | null;
  readonly match: Readonly<{ field: string }> | null;
  readonly exclude: Readonly<{ field: string }> | null;
  readonly subtree: string | null;
  readonly subtreeDefault?: boolean;
  readonly currentMember: boolean;
  readonly singleValue: string | null;
  readonly exclusiveGroup: string | null;
  readonly aliasOf: string | null;
  readonly sentinels:
    | readonly Readonly<{ value: string; label: string }>[]
    | null;
  readonly wire:
    | Readonly<{ kind: "param"; name: string }>
    | Readonly<{ kind: "range"; from: string; to: string; presence?: string }>;
}

const isFilterKind = (kind: string): kind is FilterKind =>
  FILTER_KINDS.some((candidate) => candidate === kind);

/** A declared option preset as a filter patch; anything else is not one. */
const presetPatch = (expand: unknown): FilterPatch | undefined => {
  if (typeof expand !== "object" || expand === null || Array.isArray(expand))
    return undefined;
  const patch: FilterPatch = {};
  for (const [key, value] of Object.entries(expand)) {
    if (
      typeof value === "string" ||
      typeof value === "number" ||
      typeof value === "boolean" ||
      value === null
    )
      patch[key] = value;
    else if (Array.isArray(value)) patch[key] = value.map(String);
  }
  return patch;
};

/** Resolve a declared preset to its patch. Unknown values expand to nothing. */
export const presetExpand =
  (presets: ReadonlyMap<string, FilterPatch>) =>
  (value: string): FilterPatch =>
    presets.get(value) ?? {};

/** The option presets a descriptor declares, by option value. */
const declaredPresets = (
  descriptor: FilterDescriptorFacets,
): ReadonlyMap<string, FilterPatch> =>
  new Map(
    (descriptor.options ?? []).flatMap((option) => {
      const patch = presetPatch(option.expand);
      return typeof option.value === "string" && patch
        ? [[option.value, patch] as const]
        : [];
    }),
  );

/**
 * One declared filter descriptor as the framework-free wire spec that
 * `buildFiltersFromManifest` reads. The browser adds presentation and option
 * discovery on top; Problems compile it with entity-id brands (#2433).
 *
 * Expansion precedence matches the declaration: option presets win, then the
 * descriptor's named rule, then a param-wired range passes its value through.
 */
export const filterSpecFromDescriptor = (
  descriptor: FilterDescriptorFacets,
  runtime: {
    brand?: (value: string) => string;
    rule?: (value: string) => FilterPatch;
  } = {},
): FilterSpecCore => {
  if (!isFilterKind(descriptor.kind))
    throw new Error(
      `${descriptor.columnId} declares unknown filter kind ${descriptor.kind}`,
    );
  const kind = descriptor.kind;
  const presets = declaredPresets(descriptor);
  const wire = descriptor.wire;
  const dateRange =
    kind === "range" &&
    wire.kind === "range" &&
    (descriptor.range === null
      ? wire.from.endsWith("From") && wire.to.endsWith("To")
      : descriptor.range.kind === "date");
  const expand = presets.size
    ? presetExpand(presets)
    : (runtime.rule ??
      (kind === "range" && wire.kind === "param"
        ? (value: string) => ({ [wire.name]: value })
        : undefined));
  return {
    columnId: descriptor.columnId,
    kind,
    ...(descriptor.field === null ? {} : { field: descriptor.field }),
    ...(descriptor.urlKey === descriptor.columnId
      ? {}
      : { urlKey: descriptor.urlKey }),
    ...(runtime.brand ? { brand: runtime.brand } : {}),
    ...(expand ? { expand } : {}),
    ...(kind === "range" && wire.kind === "range"
      ? {
          range: {
            from: wire.from,
            to: wire.to,
            ...(dateRange && wire.presence ? { presence: wire.presence } : {}),
            ...(dateRange
              ? {}
              : {
                  number: {
                    ...(descriptor.range?.nonnegative
                      ? { nonnegative: true }
                      : {}),
                    ...(descriptor.range?.int ? { int: true } : {}),
                    ...(descriptor.range?.describe
                      ? { describe: descriptor.range.describe }
                      : {}),
                  },
                }),
          },
        }
      : {}),
    ...(descriptor.nullable === null ? {} : { nullable: descriptor.nullable }),
    ...(descriptor.match === null ? {} : { match: descriptor.match }),
    ...(descriptor.exclude === null ? {} : { exclude: descriptor.exclude }),
    ...(descriptor.subtree === null ? {} : { subtree: descriptor.subtree }),
    ...(descriptor.subtreeDefault === false ? { subtreeDefault: false } : {}),
    ...(descriptor.currentMember ? { currentMember: true } : {}),
    ...(descriptor.singleValue === null ? {} : { singleValue: true }),
    ...(descriptor.exclusiveGroup === null
      ? {}
      : { exclusiveGroup: descriptor.exclusiveGroup }),
    ...(descriptor.aliasOf === null ? {} : { aliasOf: descriptor.aliasOf }),
    ...(descriptor.sentinels === null
      ? {}
      : { sentinels: descriptor.sentinels }),
  };
};
