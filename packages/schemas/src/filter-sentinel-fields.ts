/**
 * Column-filter tokens beside a value filter's picked values. A declaration
 * primitive (saved views name them) shared by the filter runtime.
 *
 * Double-underscored so they can't collide with anything a real option
 * carries — a uuid, an enum slug, or a user-authored tag. They never reach the
 * include wire: `buildFiltersFromManifest` partitions them out and emits the filter's
 * generated keys instead — Any value / No value as its `presenceFilter`, Match
 * all as its match key, an excluded value as its Exclude key — so the runtime
 * input schemas never see them. Nullable Exclude keys explicitly accept
 * FILTER_NONE to negate the same missing-value predicate.
 */
import { CURRENT_MEMBER_FILTER } from "@cubby/schemas/values/filter";
import { humanize } from "@cubby/schemas/values/text-case";

/** One label rule for compiled field facts and ad-hoc filter adapters. */
export const filterFieldLabel = (spec: {
  label?: string | null;
  placeholder: string;
  columnId: string;
  kind: string;
}): string => {
  if (spec.label) return spec.label;
  const related = /^(Filter|Search)( by)? related\b/iu.test(spec.placeholder);
  const noun = spec.placeholder
    .replace(/^(Filter|Search)( by)?( related)?\s*/iu, "")
    .replace(
      related ? /\s*(id|presence)?\.\.\.$/iu : /\s*(presence)?\.\.\.$/iu,
      "",
    )
    .trim();
  if (!noun) return humanize(spec.columnId);
  return spec.kind === "presence"
    ? `Has ${noun.toLowerCase()}`
    : noun.slice(0, 1).toUpperCase() + noun.slice(1);
};

export const FILTER_ANY = "__any__";
export const FILTER_NONE = "__none__";
/** "Mine" as a nullable Ledger Party filter's value: the signed-in member's
 * records, and those nobody is known to own. */
export const MINE_FILTER = [CURRENT_MEMBER_FILTER, FILTER_NONE];
export const FILTER_ALL = "__all__";
/** A hierarchical reference's "Include sub-…" toggle switched off. */
export const FILTER_EXACT = "__exact__";
/** A normally exact relationship filter explicitly includes descendants. */
export const FILTER_SUBTREE = "__subtree__";

/** Explicit modes override a reference filter's manifest default. */
export const includesSubtree = (
  values: readonly string[],
  defaultValue = true,
): boolean =>
  values.includes(FILTER_EXACT)
    ? false
    : values.includes(FILTER_SUBTREE)
      ? true
      : defaultValue;

export const withSubtree = (
  values: readonly string[],
  include: boolean,
  defaultValue = true,
): string[] => [
  ...values.filter(
    (value) => value !== FILTER_EXACT && value !== FILTER_SUBTREE,
  ),
  ...(include === defaultValue
    ? []
    : [include ? FILTER_SUBTREE : FILTER_EXACT]),
];
/**
 * Marks an excluded value ("is not") in a value filter's list; the codecs
 * move it to the filter's generated Exclude key.
 */
export const FILTER_NOT_PREFIX = "__not__:";
/**
 * Escapes a literal option value (such as an arbitrary Product or Recipe tag)
 * whose raw string collides with a filter control token (`__any__`, `__none__`,
 * `__all__`, `__exact__`, `__subtree__`, `__not__:*`) or this prefix itself.
 * Ordinary values pass through unchanged so existing URLs and saved views stay
 * readable and backward-compatible.
 */
export const FILTER_LITERAL_PREFIX = "__val__:";

const FILTER_CONTROL_TOKENS: ReadonlySet<string> = new Set([
  FILTER_ANY,
  FILTER_NONE,
  FILTER_ALL,
  FILTER_EXACT,
  FILTER_SUBTREE,
]);

/** Whether a token in a value-filter list is a control sentinel or exclusion. */
const isFilterControlToken = (value: string): boolean =>
  FILTER_CONTROL_TOKENS.has(value) || value.startsWith(FILTER_NOT_PREFIX);

/** Encode an arbitrary literal value so it cannot collide with filter control tokens. */
export const encodeFilterLiteral = (value: string): string =>
  isFilterControlToken(value) || value.startsWith(FILTER_LITERAL_PREFIX)
    ? `${FILTER_LITERAL_PREFIX}${value}`
    : value;

/** Decode a literal option value previously encoded with {@link encodeFilterLiteral}. */
export const decodeFilterLiteral = (value: string): string =>
  value.startsWith(FILTER_LITERAL_PREFIX)
    ? value.slice(FILTER_LITERAL_PREFIX.length)
    : value;

/** The excluded value a list item names, or undefined for an included one. */
export const excludedFilterValue = (value: string): string | undefined =>
  value.startsWith(FILTER_NOT_PREFIX)
    ? value.slice(FILTER_NOT_PREFIX.length)
    : undefined;

/** The separator between a value list's items, in its URL param and typed entry. */
export const FILTER_LIST_SEPARATOR = ",";
const FILTER_LIST_ESCAPE = "\\";

/**
 * A value list as one URL param. A comma or backslash inside a value is
 * backslash-escaped, so a picked tag `quick, easy` stays one value.
 */
export const joinFilterList = (values: readonly string[]): string =>
  values
    .map((value) =>
      value
        .replaceAll(
          FILTER_LIST_ESCAPE,
          `${FILTER_LIST_ESCAPE}${FILTER_LIST_ESCAPE}`,
        )
        .replaceAll(
          FILTER_LIST_SEPARATOR,
          `${FILTER_LIST_ESCAPE}${FILTER_LIST_SEPARATOR}`,
        ),
    )
    .join(FILTER_LIST_SEPARATOR);

/**
 * A URL param back into the values {@link joinFilterList} wrote: split on
 * unescaped commas, unescaped, trimmed, empties dropped. Only `\,` and `\\`
 * are escapes; any other backslash stays literal, so a link written before
 * escaping (`?tags=a,b`, `?tags=path\alpha`) reads as it always did.
 */
export const splitFilterList = (raw: string | undefined): string[] => {
  const values: string[] = [];
  let current = "";
  const text = raw ?? "";
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index]!;
    const next = text[index + 1];
    if (
      char === FILTER_LIST_ESCAPE &&
      (next === FILTER_LIST_SEPARATOR || next === FILTER_LIST_ESCAPE)
    ) {
      index += 1;
      current += next;
    } else if (char === FILTER_LIST_SEPARATOR) {
      values.push(current);
      current = "";
    } else current += char;
  }
  values.push(current);
  return values.map((value) => value.trim()).filter(Boolean);
};

/** Typed entry (an external id list): every comma separates two values. */
export const splitTypedList = (raw: string): string[] =>
  raw
    .split(FILTER_LIST_SEPARATOR)
    .map((part) => part.trim())
    .filter(Boolean);

/** A value list split into its included and excluded ("is not") values. */
export const splitExcluded = (values: readonly string[]) => {
  const included: string[] = [];
  const excluded: string[] = [];
  for (const value of values) {
    const item = excludedFilterValue(value);
    if (item === undefined) included.push(value);
    else excluded.push(item);
  }
  return { included, excluded };
};

/** Whether a filter kind gets a generated Exclude ("is not") key: the
 * multi-value kinds, for entity and relation lists alike. */
export const excludableFilterKind = (kind: string): boolean =>
  kind === "multiselect" || kind === "idMulti";

/** The generated Exclude key of a filter column. */
export const filterExcludeField = <K extends string>(
  columnId: K,
): `${K}Exclude` => `${columnId}Exclude`;

/**
 * Whether a value passes a value filter's two sides: in `include` (absent
 * means every value) and not in `exclude`. The one membership rule every
 * hand-built server input with an `*Exclude` key applies, so "is" and
 * "is not" compose the same way as the generated SQL predicates.
 */
export const matchesIncludeExclude = (
  value: unknown,
  include: readonly unknown[] | undefined,
  exclude: readonly unknown[] | undefined,
): boolean =>
  (!include || include.includes(value)) && !exclude?.includes(value);

/** The values of `all` that pass {@link matchesIncludeExclude}, in order. */
export const includeExcludeValues = <T>(
  all: readonly T[],
  include: readonly unknown[] | undefined,
  exclude: readonly unknown[] | undefined,
): T[] => all.filter((value) => matchesIncludeExclude(value, include, exclude));

/**
 * A hand-built input's value-list key beside its generated Exclude key, both
 * validated by the same list schema: `{ kinds, kindsExclude }`. Spread into
 * the input object so "is not" can never be declared on one side only.
 */
export const valueListFilterFields = <K extends string, TList>(
  key: K,
  list: TList,
): { [P in K | `${K}Exclude`]: TList } =>
  // SAFETY: the two keys are exactly `key` and `filterExcludeField(key)`.
  ({ [key]: list, [filterExcludeField(key)]: list }) as {
    [P in K | `${K}Exclude`]: TList;
  };
