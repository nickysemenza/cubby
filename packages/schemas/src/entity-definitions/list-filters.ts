import type { FILTER_KINDS } from "@cubby/schemas/entity-definitions/definition-constants";
import type { ShortcodeEntity } from "@cubby/schemas/entity-manifest";
import {
  decodeFilterLiteral,
  encodeFilterLiteral,
  FILTER_ALL,
  FILTER_ANY,
  FILTER_EXACT,
  FILTER_LITERAL_PREFIX,
  FILTER_SUBTREE,
  includesSubtree,
  withSubtree,
  FILTER_LIST_SEPARATOR,
  joinFilterList,
  FILTER_NONE,
  FILTER_NOT_PREFIX,
  filterExcludeField,
  splitExcluded,
  splitFilterList,
} from "@cubby/schemas/filter-sentinel-fields";
import {
  CURRENT_MEMBER_FILTER,
  describeNumberRangeBounds,
  describeRangeBounds,
  type NumberRange,
  parseNumberRangeBounds,
  parseRangeBounds,
  UNRESOLVABLE_ENTITY_FILTER,
} from "@cubby/schemas/values/filter";
import { humanize } from "@cubby/schemas/values/text-case";
import { countLabel } from "@cubby/schemas/values/pluralize";
import { partition } from "es-toolkit";
import { match } from "ts-pattern";
import { z } from "zod";

/**
 * text: substring match. multiselect: any-of a set of enum values. presence:
 * "has" | "none". boolean: "true" | "false". idMulti: any-of a set of branded
 * entity ids. range: preset key expanding to a {from,to} pair, or a date or
 * number range's `from..to` bounds.
 */
export type FilterKind = (typeof FILTER_KINDS)[number];

/** Scalar values accepted by the server-side filter contracts. */
type FilterScalar = string | number | boolean;

/** Values written into a named server filter patch. */
type FilterOutputValue = FilterScalar | string[] | null | undefined;

/** The open field set shared by generated entity filter schemas. */
export type FilterPatch = Partial<Record<string, FilterOutputValue>>;

/** URL search values after the router's ingress parser has accepted them. */
export type FilterSearch = Readonly<Record<string, string | undefined>>;

const filterSearchValueSchema = z.string().optional();

/** Parse router search state into the string-valued filter representation. */
const parseFilterSearch = <TSearch extends NonNullable<unknown>>(
  input: TSearch,
) => {
  const parsed: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(input)) {
    const result = filterSearchValueSchema.safeParse(value);
    if (result.success) parsed[key] = result.data;
  }
  return parsed satisfies FilterSearch;
};

export interface FilterSpecCore {
  columnId: string;
  field?: string;
  /**
   * URL search-param key. Defaults to `columnId`; override only to keep an
   * established link shape working (expenses' name filter is `?q=`).
   */
  urlKey?: string;
  kind: FilterKind;
  brand?: (value: string) => string;
  /** Declared target for the shortcode-native reference, when applicable. */
  referenceEntity?: ShortcodeEntity;
  /** Compiled discovery policy; identity belongs to the target entity. */
  optionSource?:
    | { kind: "fixed" }
    | {
        kind: "entity";
        entity: string;
        optionsKind?:
          | "locationWithInventory"
          | "ingredientWithProduct"
          | "locationIdentityProduct";
      }
    | { kind: "relation"; entity: string; relationKey: string };
  /** A declaration-scoped roster served by the existing option read. */
  referenceOptionsKind?:
    | "locationWithInventory"
    | "ingredientWithProduct"
    | "locationIdentityProduct";
  expand?: (value: string) => FilterPatch;
  /**
   * A range's bound keys. Beside its presets, the filter's value can be the
   * bounds themselves, `from..to` (`parseRangeBounds`): each side a date or a
   * relative date token the server resolves (`..@today-1d`), or under
   * `number` a number the declaration accepts (`1.5..48`).
   */
  range?: { from: string; to: string; number?: NumberRange; presence?: string };
  /** An id scope the server accepts one value for: the control picks one. */
  singleValue?: boolean;
  /**
   * Scopes sharing a group hold one value between them (Email's Purchase,
   * Vendor and Vendor account): picking one replaces the others.
   */
  exclusiveGroup?: string;
  /**
   * The filter this one duplicates under an older deep-link key (task
   * `relatedParentTaskId` → `parentTaskId`). The codec decodes it into that
   * filter's state and never writes it, so there is one editable state.
   */
  aliasOf?: string;
  /**
   * Marks a picklist as covering a NULLABLE column: the control gains the
   * Any value / No value options below, and the builder routes them to
   * `field` (a `presenceFilter`) instead of into the value list. `multiselect`
   * / `idMulti`, and nullable stored boolean filters. A `presence` kind IS
   * this filter, for relations with no picklist.
   *
   * `label` is the noun in a tab title's "Has {label}".
   */
  nullable?: { field: string; label: string };
  /** A multi-valued field's Match all key: the control offers Match any | all. */
  match?: { field: string };
  /**
   * The generated Exclude key: the control offers is | is not, and the column
   * state carries excluded values with {@link FILTER_NOT_PREFIX}.
   */
  exclude?: { field: string };
  /**
   * The key of the reference's generated "Include sub-…" toggle. Its control
   * sits in this filter's editor; explicit modes override `subtreeDefault`.
   * The URL keeps the toggle's own key.
   */
  subtree?: string;
  /** Older relationship predicates stay exact unless descendants are requested. */
  subtreeDefault?: boolean;
  /** Offers `@me`, the signed-in member (ADR 0018). */
  currentMember?: boolean;
  /** Token values (Household, Unknown) offered beside the roster and sent
   * unbranded; the server resolves them. */
  sentinels?: ReadonlyArray<{ value: string; label: string }>;
}

/**
 * Picklist sentinels for a nullable column.
 *
 * Double-underscored so they can't collide with anything a real option carries
 * — a uuid, an enum slug, or a user-authored tag. Include tokens never reach the wire:
 * `buildFiltersFromManifest` partitions them out and emits a `presenceFilter`
 * instead. Nullable Exclude schemas accept FILTER_NONE explicitly.
 */
// Hierarchy modes use the toggle's own URL key instead of entering its value
// list (`includeSubLocations=false`, `projectIdIncludeDescendants=true`).
export {
  FILTER_ALL,
  FILTER_ANY,
  FILTER_EXACT,
  FILTER_SUBTREE,
  FILTER_NONE,
  withSubtree,
};

/**
 * A hand-written multi-value filter spec. Like a generated one it gets its
 * `${columnId}Exclude` key, so the control offers is | is not; pass
 * `{ exclude: false }` only when the server input has no Exclude key. A
 * single-value scope never excludes. `cubby/multi-filter-spec` requires every
 * hand-written multiselect / idMulti spec to go through here.
 */
export const multiFilterSpec = <
  TSpec extends FilterSpecCore & { kind: "multiselect" | "idMulti" },
>(
  spec: TSpec & { exclude?: never },
  options: { exclude?: false } = {},
): TSpec =>
  options.exclude === false || spec.singleValue
    ? spec
    : { ...spec, exclude: { field: filterExcludeField(spec.columnId) } };

const isSentinel = (value: string): boolean =>
  value === FILTER_ANY ||
  value === FILTER_NONE ||
  value === FILTER_ALL ||
  value === FILTER_EXACT ||
  value === FILTER_SUBTREE;

// Only the tokens declared by a filter have special meaning.
function effectiveMultiInclude(spec: FilterSpecCore, values: string[]) {
  const [tokens, rest] = partition(
    values,
    (value) =>
      (spec.nullable !== undefined &&
        (value === FILTER_ANY || value === FILTER_NONE)) ||
      (spec.match !== undefined && value === FILTER_ALL) ||
      (spec.subtree !== undefined &&
        (value === FILTER_EXACT || value === FILTER_SUBTREE)),
  );
  const wantsNone = tokens.includes(FILTER_NONE);
  const wantsAny = tokens.includes(FILTER_ANY);
  const allPresence = wantsNone && wantsAny;
  // Any value covers the picks. With No value as well it covers every row.
  const picked = wantsAny ? [] : rest;
  const presence = allPresence
    ? undefined
    : wantsAny
      ? FILTER_ANY
      : wantsNone
        ? FILTER_NONE
        : undefined;
  return {
    picked,
    presence,
    matchesAll: picked.length > 0 && tokens.includes(FILTER_ALL),
    allPresence,
  };
}

/**
 * The two options a `nullable` picklist prepends to its roster.
 *
 * `meta` renders them in the eyebrow register (mono/uppercase/slate, with a
 * rule beneath) so a predicate about the data doesn't read as a row of it.
 */
export const nullableSentinelOptions = (): Array<{
  value: string;
  label: string;
  meta: true;
}> => [
  { value: FILTER_ANY, label: "Any value", meta: true },
  { value: FILTER_NONE, label: "No value", meta: true },
];

/** A column filter's state: TanStack stores whatever we set on it. */
export type FilterValue = string | string[] | undefined;

/** First value of a filter, whether it's stored as a scalar or an array. */
const single = (value: FilterValue): string | undefined =>
  Array.isArray(value) ? (value[0] ?? undefined) : value || undefined;

/**
 * All values of a filter, normalizing a scalar up into a single-element array.
 *
 * That normalization is load-bearing, not defensive: a scalar `"a"` and an
 * array `["a"]` are the same filter but produce DIFFERENT React Query keys.
 * Callers that derive filters through different paths (the ledger table and
 * the analytics view both build `ExpenseFilters`) would otherwise open two
 * cache entries holding identical results, and the UI flashes between them.
 * Everything funnels through here so one shape reaches the wire.
 */
const many = (value: FilterValue): string[] | undefined => {
  // Picked values pass through whole: a tag may contain a comma.
  const values = Array.isArray(value) ? value : value ? [value] : [];
  return values.length ? values : undefined;
};

const parseFilterValue = <TValue>(value: TValue): FilterValue => {
  const parsed = z
    .union([z.string(), z.array(z.string())])
    .optional()
    .safeParse(value);
  return parsed.success ? parsed.data : undefined;
};

/**
 * Column-filter state → the server's `*Filters` object.
 *
 * Returns only the keys that are actually filtered — an absent key means "no
 * constraint", which is what every `*FiltersSchema` expects. Empty arrays
 * collapse to absent for the same reason (and so `eqAny` can never be handed
 * a set that would degenerate into `IN ()`).
 */
export function buildFiltersFromManifest(
  specs: readonly FilterSpecCore[],
  get: (columnId: string) => FilterValue,
) {
  const filters: FilterPatch = {};
  const brand = (spec: FilterSpecCore, value: string): string => {
    // `@me` stays a token on the wire; the entity kernel resolves it.
    if (
      (value === CURRENT_MEMBER_FILTER && spec.currentMember) ||
      spec.sentinels?.some((sentinel) => sentinel.value === value)
    )
      return value;
    try {
      return spec.brand?.(value) ?? value;
    } catch {
      // A malformed or deleted public reference is still a requested
      // constraint. Keep it explicit so the repository resolves it to zero
      // rows instead of widening the list as though the URL had no filter.
      return UNRESOLVABLE_ENTITY_FILTER;
    }
  };

  for (const spec of specs) {
    // An alias's value lives in its canonical filter's state.
    if (spec.aliasOf) continue;
    const raw = get(spec.columnId);
    const field = spec.field ?? spec.columnId;

    const patch = match(spec.kind)
      .with("text", "presence", () => {
        const value = single(raw);
        return value ? { [field]: value } : undefined;
      })
      .with("boolean", () => {
        const value = single(raw);
        if (spec.nullable && (value === FILTER_NONE || value === FILTER_ANY))
          return {
            [spec.nullable.field]: value === FILTER_NONE ? "none" : "has",
          };
        return value === "true" || value === "false"
          ? { [field]: value === "true" }
          : undefined;
      })
      .with("multiselect", "idMulti", () => {
        const all = many(raw);
        if (!all) return undefined;
        const { included: values, excluded } = splitExcluded(all);
        const { picked, presence, matchesAll, allPresence } =
          effectiveMultiInclude(spec, values);
        const patch: FilterPatch = {};
        const exclude = spec.exclude?.field;
        const excludedParsed = exclude
          ? excluded.map((value) => {
              if (spec.nullable && value === FILTER_NONE) return FILTER_NONE;
              const raw = decodeFilterLiteral(value);
              if (
                spec.nullable &&
                (raw === FILTER_NONE || raw.startsWith(FILTER_LITERAL_PREFIX))
              ) {
                return encodeFilterLiteral(raw);
              }
              return brand(spec, raw);
            })
          : [];
        if (exclude && excludedParsed.length) patch[exclude] = excludedParsed;
        if (allPresence) return Object.keys(patch).length ? patch : undefined;
        const parsed = picked.map((value) =>
          brand(spec, decodeFilterLiteral(value)),
        );
        if (parsed.length) patch[field] = parsed;
        if (spec.nullable && presence)
          patch[spec.nullable.field] =
            presence === FILTER_NONE ? "none" : "has";
        if (spec.match && matchesAll) patch[spec.match.field] = "all";
        if (spec.subtree && (parsed.length || excludedParsed.length)) {
          const defaultMode = spec.subtreeDefault !== false;
          const subtree = includesSubtree(values, defaultMode);
          if (subtree !== defaultMode) patch[spec.subtree] = subtree;
        }
        return Object.keys(patch).length ? patch : undefined;
      })
      .with("range", () => {
        const value = single(raw);
        if (value === undefined) return undefined;
        if (spec.range?.presence && (value === "none" || value === "has"))
          return {
            [spec.range.presence]: value,
          };
        // Explicit bounds set the range's own keys; a preset owns several
        // server fields at once (dateFrom+dateTo), so its expander returns
        // the whole patch rather than one value.
        const bounds = spec.range && parseRangeBounds(value);
        if (spec.range?.number && bounds) {
          // A bound the declaration rejects (a hand-edited `..-3`) drops,
          // rather than failing the whole list query.
          const numbers = parseNumberRangeBounds(value, spec.range.number);
          if (numbers === undefined) return undefined;
          const patch: FilterPatch = {};
          if (numbers.min !== undefined) patch[spec.range.from] = numbers.min;
          if (numbers.max !== undefined) patch[spec.range.to] = numbers.max;
          return patch;
        }
        if (spec.range && bounds) {
          const patch: FilterPatch = {};
          if (bounds.from) patch[spec.range.from] = bounds.from;
          if (bounds.to) patch[spec.range.to] = bounds.to;
          return patch;
        }
        return spec.expand?.(value);
      })
      .exhaustive();

    // Two filters writing one any-of list (a preset beside its column's
    // picks: Tasks "Has open task" with status Done) union their values.
    if (patch)
      for (const [key, value] of Object.entries(patch)) {
        const existing = filters[key];
        filters[key] =
          Array.isArray(existing) && Array.isArray(value)
            ? [...new Set([...existing, ...value])]
            : value;
      }
  }

  return filters;
}

/**
 * Exclude matching records from a grouped section, as its next column-filter
 * value: the section's value joins the excluded ones, so the grouping stays
 * and the section goes. A level section stands for its key's descendants,
 * so "Include sub-…" turns on. The no-value section negates its canonical
 * missing-value predicate, retaining all prior selections. Unavailable operations retain
 * their reason so every shared header can explain the limitation.
 */
export const sectionExclusion = (
  spec: FilterSpecCore,
  section: Readonly<{ key: string; subtree?: boolean }>,
  values: readonly string[],
): { values: string[]; reason: null } | { values: null; reason: string } => {
  if (section.key === FILTER_NONE) {
    if (!spec.nullable || spec.exclude?.field === undefined)
      return {
        values: null,
        reason: "This filter cannot exclude missing values.",
      };
    const missing = `${FILTER_NOT_PREFIX}${FILTER_NONE}`;
    return {
      values: values.includes(missing) ? [...values] : [...values, missing],
      reason: null,
    };
  }
  if (spec.exclude?.field === undefined)
    return {
      values: null,
      reason: "This field does not support record exclusion.",
    };
  // Include and exclude share one hierarchy mode. Changing it would also
  // change an existing selection, so a mixed-scope exclusion is unavailable.
  if (
    spec.subtree &&
    values.some((value) => value !== "" && !isSentinel(value)) &&
    includesSubtree(values, spec.subtreeDefault !== false) !==
      (section.subtree === true)
  )
    return {
      values: null,
      reason: `This section needs Include sub… ${section.subtree ? "on" : "off"}. Changing it here would alter an existing filter. Choose that setting in Filters first.`,
    };
  const hidden = `${FILTER_NOT_PREFIX}${encodeFilterLiteral(section.key)}`;
  const next = values.includes(hidden) ? [...values] : [...values, hidden];
  return {
    values: spec.subtree
      ? withSubtree(
          next,
          section.subtree === true,
          spec.subtreeDefault !== false,
        )
      : next,
    reason: null,
  };
};

/**
 * Does one cell value satisfy a multiselect column filter?
 * (Client-side tables hold one value per cell, so Match all is moot here.)
 *
 * Sentinels mirror `eqAnyOrPresence` server-side, including its OR rule:
 * `["projA", FILTER_NONE]` is "project A *or* unassigned", not a contradiction.
 */
function matchesMultiSelect<TFilterValue>(
  value: string | null | undefined,
  filterValue: TFilterValue,
): boolean {
  const parsed = parseFilterValue(filterValue);
  if (!Array.isArray(parsed) || parsed.length === 0) return true;
  const { included: selected, excluded } = splitExcluded(parsed);
  // "" counts as absent: clearing an inline text edit writes an empty string,
  // and the `(none)` option has to find those rows too.
  const isEmpty = value == null || value === "";
  if (
    excluded.some((item) =>
      isEmpty
        ? item === FILTER_NONE
        : item !== FILTER_NONE && decodeFilterLiteral(item) === value,
    )
  )
    return false;
  if (selected.length === 0) return true;

  const wantsNone = selected.includes(FILTER_NONE);
  const wantsAny = selected.includes(FILTER_ANY);
  // Both sentinels together are `IS NULL OR IS NOT NULL` — every row.
  if (wantsNone && wantsAny) return true;
  if (wantsNone && isEmpty) return true;
  if (wantsAny && !isEmpty) return true;
  const picked = selected.filter((item) => !isSentinel(item));
  if (picked.length === 0 && !wantsNone && !wantsAny) return true;

  return !isEmpty && picked.some((item) => decodeFilterLiteral(item) === value);
}

/**
 * Builds a client-side filterFn for a multiselect column over an arbitrary cell
 * shape. `read` narrows the raw cell value to the string the roster holds — the
 * project column's accessor yields `{id, name}`, so it reads `.id`.
 *
 * A factory rather than a 4th parameter: TanStack's `FilterFn` signature already
 * claims that slot for `addMeta`.
 */
export const multiSelectFilterFnBy =
  <TCellValue, TFilterValue>(
    read: (value: TCellValue) => string | null | undefined,
  ) =>
  (
    row: { getValue: (id: string) => TCellValue },
    columnId: string,
    filterValue: TFilterValue,
  ): boolean =>
    matchesMultiSelect(read(row.getValue(columnId)), filterValue);

/**
 * Client-side filterFn for a multiselect column whose cell value is the roster
 * string itself.
 *
 * Required, not optional, on every client-side table. TanStack picks a filterFn
 * from the ROW value's type, not the filter value's — a string column handed
 * `["a","b"]` resolves to `includesString`, which tests
 * `String(rowValue).includes("a,b")` and so matches nothing, silently. Server
 * tables (`manualFiltering: true`) never run this.
 */
export const multiSelectFilterFn = multiSelectFilterFnBy((v) =>
  v == null ? null : String(v),
);

/** Kinds whose column-filter state is an array rather than a scalar. */
const MULTI_KINDS: ReadonlySet<FilterKind> = new Set<FilterKind>([
  "multiselect",
  "idMulti",
]);

export const isMultiFilterKind = (kind: FilterKind): boolean =>
  MULTI_KINDS.has(kind);

/**
 * The single value of a `oneOrMany` filter, or undefined when it holds a set.
 *
 * For UI that can only mirror one value — the expenses analytics matrix
 * highlights a single (trade, costType) cell, so a multi-trade filter has no
 * cell to light up.
 */
export const soleValue = <T>(value: T | T[] | undefined): T | undefined => {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) return value;
  return value.length === 1 ? value[0] : undefined;
};

//
// Filters live in the URL so a filtered view is shareable, bookmarkable, and
// survives a reload. Sets are comma-joined (`?trade=drywall,electrical`),
// matching the `sort=name,-createdAt` convention already used for sorting.
//
// TanStack Router's default `stringifySearch` JSON-encodes a non-string value,
// which would give `?trade=%5B%22drywall%22%2C...%5D`. There's no custom
// parseSearch/stringifySearch on this router, so arrays are joined on write and
// split on read here (`joinFilterList` / `splitFilterList`, which escape a
// comma inside a value) — uniformly, from the manifest, so no two keys can end
// up encoding differently.

/** The one search-param key a spec reads and writes. */
export const filterUrlKey = (
  spec: Pick<FilterSpecCore, "urlKey" | "columnId">,
): string => spec.urlKey ?? spec.columnId;

/**
 * The specs that hold filter state of their own: everything but the
 * "Include sub-…" toggles, which ride in their parent filter's state.
 */
export const editableFilterSpecs = <TSpec extends FilterSpecCore>(
  specs: readonly TSpec[],
): TSpec[] => {
  const companions = new Set(
    specs.flatMap((spec) => (spec.subtree ? [spec.subtree] : [])),
  );
  return specs.filter(
    (spec) =>
      !companions.has(spec.field ?? spec.columnId) &&
      !companions.has(filterUrlKey(spec)),
  );
};

/**
 * The URL keys a spec writes: its own, plus a folded-in subtree toggle's and
 * its Exclude key's.
 */
const ownedUrlKeys = (spec: FilterSpecCore): string[] => {
  const exclude = spec.exclude?.field;
  return [
    filterUrlKey(spec),
    ...(spec.subtree ? [spec.subtree] : []),
    ...(exclude ? [exclude] : []),
  ];
};

/**
 * Everything a table needs to move filters between state and the URL,
 * compiled once from an entity's specs: the exact search-param keys the
 * filters own and the encode/decode over them. Ownership and encoding come
 * from the same walk, so a table can never claim (or delete) a key it does
 * not encode.
 */
export interface FilterCodec {
  /** Search-param keys the table owns — it may write and clear these. */
  readonly keys: readonly string[];
  encode(
    get: (columnId: string) => FilterValue,
  ): Record<string, string | undefined>;
  decode<TSearch extends NonNullable<unknown>>(
    search: TSearch,
  ): ColumnFilterValue[];
}

export type ColumnFilterValue = { id: string; value: string | string[] };

export const compileFilterCodec = (
  specs: readonly FilterSpecCore[],
): FilterCodec => {
  const editable = editableFilterSpecs(specs);
  return {
    keys: editable.flatMap(ownedUrlKeys),
    encode: (get) => encodeEditableFilters(editable, get),
    decode: (search) => decodeEditableFilters(editable, search),
  };
};

/**
 * The search param that records a person clearing an entity's declared
 * default filter (`presentation.list.initialFilter`). Without it an empty
 * filter URL is indistinguishable from "never touched" and would reopen the
 * default.
 */
export const FILTERS_KEY = "filters";
const FILTERS_CLEARED = "none";

/**
 * The column filters a list opens with: the URL's own when it names any, else
 * the declared default, unless the URL says the default was cleared.
 */
export const resolveOpeningFilters = <TSearch extends NonNullable<unknown>>(
  urlFilters: { id: string; value: unknown }[],
  search: TSearch,
  initialFilter: { id: string; value: unknown }[],
): { id: string; value: unknown }[] => {
  if (urlFilters.length > 0) return urlFilters;
  return parseFilterSearch(search)[FILTERS_KEY] === FILTERS_CLEARED
    ? urlFilters
    : initialFilter;
};

/** What `FILTERS_KEY` says for a list showing `filters`: only a cleared default is written. */
export const clearedFiltersParam = (
  filters: readonly unknown[],
  initialFilter: readonly unknown[],
) =>
  initialFilter.length > 0 && filters.length === 0
    ? FILTERS_CLEARED
    : undefined;

/** Column-filter state → search params. Absent keys mean "not filtered". */
export function encodeFilters(
  specs: readonly FilterSpecCore[],
  get: (columnId: string) => FilterValue,
) {
  return encodeEditableFilters(editableFilterSpecs(specs), get);
}

function encodeEditableFilters(
  specs: readonly FilterSpecCore[],
  get: (columnId: string) => FilterValue,
) {
  const params: Record<string, string | undefined> = {};
  const [aliases, canonical] = partition(specs, (spec) => !!spec.aliasOf);
  // An alias is read, never written: its own keys clear (the URL moves to
  // the canonical key), except one it shares with a canonical filter.
  const canonicalKeys = new Set(canonical.flatMap(ownedUrlKeys));
  for (const alias of aliases)
    for (const key of ownedUrlKeys(alias))
      if (!canonicalKeys.has(key)) params[key] = undefined;
  for (const spec of canonical) {
    const raw = get(spec.columnId);
    if (spec.kind === "text") {
      const value = single(raw);
      params[filterUrlKey(spec)] = value ? joinFilterList([value]) : undefined;
      continue;
    }
    const all = Array.isArray(raw) ? raw : raw ? [raw] : [];
    const subtree = includesSubtree(all, spec.subtreeDefault !== false);
    const { included, excluded } = splitExcluded(
      all.filter((value) => value !== FILTER_EXACT && value !== FILTER_SUBTREE),
    );
    const exclude = spec.exclude?.field;
    const values = included;
    // undefined, never "" — `stripSearchParams` only strips on undefined, so
    // an empty string would stick in the URL forever.
    params[filterUrlKey(spec)] = values.length
      ? joinFilterList(values)
      : undefined;
    if (exclude)
      params[exclude] = excluded.length ? joinFilterList(excluded) : undefined;
    if (spec.subtree) {
      const explicit =
        subtree !== (spec.subtreeDefault !== false) &&
        (values.length || excluded.length);
      if (explicit) params[spec.subtree] = String(subtree);
      else if (!(spec.subtree in params)) params[spec.subtree] = undefined;
    }
  }
  return params;
}

/** Search params → column-filter state, shaped per each spec's `kind`. */
export function decodeFilters<TSearch extends NonNullable<unknown>>(
  specs: readonly FilterSpecCore[],
  search: TSearch,
): ColumnFilterValue[] {
  return decodeEditableFilters(editableFilterSpecs(specs), search);
}

function decodeEditableFilters<TSearch extends NonNullable<unknown>>(
  specs: readonly FilterSpecCore[],
  search: TSearch,
): ColumnFilterValue[] {
  const parsedSearch = parseFilterSearch(search);
  const filters: ColumnFilterValue[] = [];
  const present = new Set(specs.map((spec) => spec.columnId));
  for (const spec of specs) {
    // An alias decodes into its canonical filter's state when that filter is
    // in play, merging with any value the canonical key carries.
    const id =
      spec.aliasOf && present.has(spec.aliasOf) ? spec.aliasOf : spec.columnId;
    const exclude = spec.exclude?.field;
    const excluded = exclude
      ? splitFilterList(parsedSearch[exclude]).map(
          (value) => `${FILTER_NOT_PREFIX}${value}`,
        )
      : [];
    const parts = [
      ...splitFilterList(parsedSearch[filterUrlKey(spec)]),
      ...excluded,
    ];
    const first = parts[0];
    if (first === undefined) continue;
    let value: string | string[] = first;
    // A multi column always holds an array, even for one value.
    if (isMultiFilterKind(spec.kind)) {
      value = parts;
      if (spec.subtree) {
        const defaultMode = spec.subtreeDefault !== false;
        const mode = parsedSearch[spec.subtree];
        const subtree = mode === "true" || (mode !== "false" && defaultMode);
        value = withSubtree(parts, subtree, defaultMode);
      }
    }
    const existing = filters.find((filter) => filter.id === id);
    if (!existing) filters.push({ id, value });
    else if (Array.isArray(existing.value) && Array.isArray(value))
      existing.value = [...new Set([...existing.value, ...value])];
  }
  return filters;
}

/**
 * The two ways a caller gets at a column's filter value, as adapters for
 * {@link buildFiltersFromManifest}'s `get`.
 *
 * Three sites build the same `specs → get → buildFiltersFromManifest`
 * sequence and must agree, because the ledger table and the analytics view
 * call the same procedure and any disagreement silently opens a second React
 * Query cache entry (see the note on `many` above). They differ only in where
 * the value comes from — live table state, or the URL when no table is
 * mounted. Naming both makes that the whole difference, rather than three
 * hand-rolled lookups that happen to match.
 */
export const filterGetterFromColumnFilters =
  <TFilterValue>(
    columnFilters: ReadonlyArray<{ id: string; value: TFilterValue }>,
  ) =>
  (columnId: string): FilterValue => {
    const raw = columnFilters.find((f) => f.id === columnId)?.value;
    return parseFilterValue(raw);
  };

export function filterGetterFromSearch<TSearch extends NonNullable<unknown>>(
  specs: readonly FilterSpecCore[],
  search: TSearch,
): (columnId: string) => FilterValue {
  const decoded = new Map(
    decodeFilters(specs, search).map((f) => [f.id, f.value]),
  );
  return (columnId) => decoded.get(columnId);
}

//
// Same shape as the filter round-trip above and, like it, needed by two callers
// that must agree: `useTableState` owns the live table state, and the tab-title
// summarizer reads the identical param straight from the URL with no table
// mounted. Kept here rather than in the table layer so the pure one has no
// React dependency to drag in.

/** One sort term. Structurally TanStack's `ColumnSort`, without the import. */
export interface SortTerm {
  id: string;
  desc: boolean;
}

/**
 * `[{id,desc},...]` → `name,-createdAt` (dash = descending); undefined if
 * empty. A single sort serializes byte-identically to the pre-multi-sort
 * format, so old URLs and the defaultSortParam comparison keep working.
 */
export function sortToParam(sorting: readonly SortTerm[]): string | undefined {
  if (sorting.length === 0) return undefined;
  return sorting
    .map((s) => `${s.desc ? "-" : ""}${s.id}`)
    .join(FILTER_LIST_SEPARATOR);
}

/** `name,-createdAt` (or legacy single `name`/`-name`) → sort terms. */
export function paramToSort<TValue>(value: TValue): SortTerm[] | undefined {
  const parsedValue = filterSearchValueSchema.safeParse(value).data;
  if (parsedValue === undefined || parsedValue.length === 0) return undefined;
  const parsed = parsedValue
    .split(FILTER_LIST_SEPARATOR)
    .map((t) => t.trim())
    .filter(Boolean)
    .map((t) => ({
      id: t.startsWith("-") ? t.slice(1) : t,
      desc: t.startsWith("-"),
    }))
    .filter((s) => s.id);
  return parsed.length ? parsed : undefined;
}

//
// Renders active filter state as short prose, for surfaces that have search
// params but no table instance — the browser tab title, which is built inside a
// route's `head` on the server. That's the constraint that shapes what follows:
// no React, no fetching, so a filter whose values are entity UUIDs can only be
// counted ("2 locations"), never named. Everything self-describing (text,
// static picklists, presence predicates) renders in full.

/** Beyond this many values a picklist collapses to `first, second +N`. */
const MAX_VALUES_PER_FILTER = 2;

/** Beyond this many filters the whole summary collapses to `… +N`. */
const MAX_SEGMENTS = 3;

/**
 * A spec plus the option roster the summarizer needs to name a picklist value.
 *
 * `options` lives on the richer `FilterSpec` in `filter-manifest.tsx` (it holds
 * icons, so it can't live in this module). Widening the parameter here rather
 * than importing that type keeps this file dependency-free while letting
 * callers pass `getEntityFilters(entity)` straight through — `FilterSpec`
 * structurally satisfies it.
 */
export type SummarizableSpec = FilterSpecCore & {
  options?: ReadonlyArray<{ value: string; label: string }>;
};

const optionLabel = (
  spec: SummarizableSpec,
  value: string,
): string | undefined =>
  spec.options?.find((option) => option.value === value)?.label;

/**
 * `Has UPC` / `No UPC` for a presence value.
 *
 * The noun comes from the spec's own `Has …` option rather than from the column
 * id, so casing the manifest already got right (`UPC`, not `Upc`) survives. The
 * `(none)` option label is deliberately not reused — it reads as an omission in
 * a list of values, but as nothing at all in a tab title.
 */
const describePresence = (spec: SummarizableSpec, value: string): string => {
  const noun =
    optionLabel(spec, "has")?.replace(/^has\s+/i, "") ??
    humanize(spec.columnId.replace(/Presence$/, "")).toLowerCase();
  return value === "none" ? `No ${noun}` : `Has ${noun}`;
};

/** `Has category` / `No category` for a nullable picklist's sentinel value. */
const describeSentinel = (label: string, value: string): string =>
  value === FILTER_NONE ? `No ${label}` : `Has ${label}`;

const collapse = (parts: string[], max: number): string => {
  const shown = parts.slice(0, max);
  const extra = parts.length - shown.length;
  return extra > 0 ? `${shown.join(", ")} +${extra}` : shown.join(", ");
};

/** One filter's values → one summary segment, or undefined to omit it. */
function describeFilter(
  spec: SummarizableSpec,
  values: string[],
): string | undefined {
  const first = values[0];
  if (first === undefined) return undefined;

  return (
    match(spec.kind)
      .with("text", () => first)
      // A range preset's value is a bare key (`30d`, `ytd`) that means nothing
      // on its own — the roster label ("Last 30 days") is the whole point.
      // `humanize` is only the fallback for a spec whose options are supplied
      // at runtime.
      .with(
        "range",
        () =>
          optionLabel(spec, first) ??
          (spec.range?.number
            ? describeNumberRangeBounds(first, spec.range.number)
            : describeRangeBounds(first)) ??
          humanize(first),
      )
      .with("presence", () => describePresence(spec, first))
      .with("boolean", () => {
        if (spec.nullable && (first === FILTER_NONE || first === FILTER_ANY))
          return describeSentinel(spec.nullable.label, first);
        const noun = humanize(spec.columnId);
        return first === "false" ? `No ${noun.toLowerCase()}` : noun;
      })
      .with("multiselect", "idMulti", () => {
        const { included, excluded } = splitExcluded(values);
        const { picked, presence, matchesAll } = effectiveMultiInclude(
          spec,
          included,
        );
        // Values of a reference are entity UUIDs whose names are only
        // resolvable at runtime, so a count is the most this surface can say.
        const labelled = (items: string[]) =>
          spec.kind === "idMulti"
            ? items.length
              ? [
                  countLabel(
                    items.length,
                    humanize(spec.columnId).toLowerCase(),
                  ),
                ]
              : []
            : items.map(
                (value) =>
                  optionLabel(spec, value) ?? decodeFilterLiteral(value),
              );
        const pickedLabels = labelled(picked);
        const nullable = spec.nullable;
        const missingExcluded = nullable && excluded.includes(FILTER_NONE);
        const notPicked = labelled(
          missingExcluded
            ? excluded.filter((value) => value !== FILTER_NONE)
            : excluded,
        );
        const joined =
          pickedLabels.length > MAX_VALUES_PER_FILTER
            ? collapse(pickedLabels, MAX_VALUES_PER_FILTER)
            : pickedLabels.join(matchesAll ? " and " : " or ");
        const parts = [
          ...(joined ? [joined] : []),
          ...(nullable && presence
            ? [describeSentinel(nullable.label, presence)]
            : []),
          ...(missingExcluded ? [`excluding missing ${nullable.label}`] : []),
          ...(notPicked.length
            ? [`not ${collapse(notPicked, MAX_VALUES_PER_FILTER)}`]
            : []),
        ];
        return parts.length ? parts.join(", ") : undefined;
      })
      .exhaustive()
  );
}

/**
 * Active filters in the URL → short human-readable segments.
 *
 * Reads through {@link decodeFilters} so the summary can never disagree with
 * what the table actually filtered by: same specs, same `urlKey` resolution,
 * same comma-splitting.
 */
function summarizeFilters(
  specs: readonly SummarizableSpec[],
  search: FilterSearch,
): string[] {
  const byColumnId = new Map(specs.map((spec) => [spec.columnId, spec]));
  const segments: string[] = [];

  for (const { id, value } of decodeFilters(specs, search)) {
    const spec = byColumnId.get(id);
    if (!spec) continue;
    const segment = describeFilter(
      spec,
      Array.isArray(value) ? value : [value],
    );
    if (segment) segments.push(segment);
  }

  return segments;
}

/** `-price` → `↓price`; `name,-createdAt` → `↑name ↓createdAt`. */
function summarizeSort(value: string | undefined): string | undefined {
  const terms = paramToSort(value);
  if (!terms) return undefined;
  return terms.map((term) => `${term.desc ? "↓" : "↑"}${term.id}`).join(" ");
}

/**
 * The whole of a list page's active state as one string: filters first, then
 * sort. Empty when the page is unnarrowed and unsorted, which is what makes the
 * caller's title collapse back to a bare `Products | cubby`.
 */
export function summarizeListState<TSearch extends NonNullable<unknown>>(
  specs: readonly SummarizableSpec[],
  search: TSearch,
): string | undefined {
  const parsedSearch = parseFilterSearch(search);
  const filters = summarizeFilters(specs, parsedSearch);
  const sort = summarizeSort(parsedSearch.sort);
  const summary = [collapse(filters, MAX_SEGMENTS), sort]
    .filter(Boolean)
    .join(" ");
  return summary || undefined;
}
