import {
  FILTER_ALL,
  FILTER_ANY,
  FILTER_EXACT,
  FILTER_SUBTREE,
  FILTER_NOT_PREFIX,
  splitExcluded,
} from "@cubby/schemas/filter-sentinel-fields";
import type { ColumnFiltersState } from "@tanstack/react-table";
import type { ReactNode } from "react";

import type {
  FilterConfig,
  FilterEditorCapabilities,
} from "~/ui/data-ink/table/table-meta";
import type { PickerOption } from "~/ui/forms/picker-option-types";

/**
 * What a filter's values are, carried from the declared filter kind so the
 * panel can show a type glyph and pick the editor: a checklist for `enum` and
 * `entity`, Any | Yes | No for `boolean` and `presence`, bounds for `date` and
 * `number`, an input for `text`.
 */
export type FilterValueType =
  | "text"
  | "enum"
  | "entity"
  | "date"
  | "number"
  | "boolean"
  | "presence";

export type FilterBarField = FilterEditorCapabilities & {
  key: string;
  type: "text" | "select" | "multiselect";
  /** A range's lowest and highest value under the other filters (server facets). */
  bounds?: { min: string | null; max: string | null };
  placeholder?: string;
  inputType?: "text" | "number" | "date";
  min?: number;
  max?: number;
  description?: string;
  unsupportedReason?: string;
  /** Facet shelf presentation rendered below or inline with the query bar. */
  shelf?: "index" | "swatches" | "toggles";
  /** Prominent "All" choice for `"index"` or `"swatches"` shelves. */
  allOption?: { label: string; count?: string; ariaLabel?: string };
  /** Eye-toggle solo behavior for `"toggles"` shelves (⌥-click, Alt+Enter, or hold). */
  solo?: {
    enabled: true;
    reserveReset?: boolean;
    mouseHold?: boolean;
    prefixOnly?: boolean;
  };
  /** Custom leading visual per option on a shelf (e.g. kind dot or member avatar). */
  renderOptionPrefix?: (option: PickerOption, active: boolean) => ReactNode;
  /** Custom trailing annotation per option on a shelf (e.g. count badge). */
  renderOptionSuffix?: (option: PickerOption, active: boolean) => ReactNode;
  /** Label for the leading scope token in the omnibar when unfiltered (e.g. `"Type"`). */
  omnibarScopeLabel?: string;
  /** Accessible label for this facet's shelf landmark or fieldset. */
  shelfLabel?: string;
};

export type Filter = {
  id: string;
  field: string;
  operator: string;
  values: string[];
};

/**
 * The table-agnostic half of the manifest filter bar.
 *
 * Tables and the calendar render the shared `FilterBar` over the same filter
 * manifest: the ledger tables, whose state lives in TanStack's
 * `columnFilters`, and the calendar, whose state lives in the URL. Only the
 * field derivation and the read/write ends differ — the adapters and the
 * draft/debounce machine below are identical, and a second hand-written copy
 * of them is exactly the drift the manifest exists to prevent.
 *
 * `ColumnFiltersState` is used as the neutral currency here rather than a
 * table concept: it is structurally `{id, value}[]`, which is also what
 * `decodeFilters` returns and what `filterGetterFromColumnFilters` reads.
 */

/** The operator a bare `values[]` implies for a field's declared type. */
export function operatorFor(field: FilterBarField): string {
  if (field.type === "text") return "contains";
  if (field.type === "multiselect") return "is_any_of";
  return "is";
}

/** Editor modes riding in a value list: they shape a pick but are not one. */
const MODE_TOKENS: ReadonlySet<string> = new Set([
  FILTER_ALL,
  FILTER_EXACT,
  FILTER_SUBTREE,
]);

/** A filter is active (counts toward "Clear N", tints its chip) once it has a real value. */
export function hasFilterValue(filter: Filter): boolean {
  return filter.values.some((value) => value !== "" && !MODE_TOKENS.has(value));
}

/**
 * The two sides of a value filter: the values it includes ("is") and the
 * ones it excludes ("is not"), each with its own chip. One value list holds
 * both; excluded values carry {@link FILTER_NOT_PREFIX}.
 */
export type FilterSide = "is" | "isNot";

/** The sides of a filter's values that hold a value, in chip order. */
export function activeSides(
  values: readonly string[] | undefined,
): FilterSide[] {
  if (values === undefined) return [];
  const { included, excluded } = splitExcluded(values);
  return [
    ...(included.some((value) => value !== "" && !MODE_TOKENS.has(value))
      ? (["is"] as const)
      : []),
    ...(excluded.length > 0 ? (["isNot"] as const) : []),
  ];
}

/**
 * Every picked value on either side, unprefixed: the ids a deferred roster
 * loads so both sides' chips can name them.
 */
export const selectedValues = (values: readonly string[]): string[] => {
  const { included, excluded } = splitExcluded(values);
  return [...pickerValues(included), ...excluded];
};

/** The values a side's picker shows: no mode tokens, excluded unprefixed. */
export function sideValues(
  values: readonly string[],
  side: FilterSide,
): string[] {
  const { included, excluded } = splitExcluded(values);
  return side === "is" ? pickerValues(included) : excluded;
}

/**
 * A picker change on one side, keeping the other side and the mode tokens.
 * The "is" side follows the Any value rule ({@link nextPickedValues}); the
 * "is not" side is a plain value list.
 */
export function withSideValues(
  previous: readonly string[],
  side: FilterSide,
  picked: readonly string[],
): string[] {
  const { included, excluded } = splitExcluded(previous);
  return side === "is"
    ? [
        ...nextPickedValues(included, picked),
        ...excluded.map((value) => `${FILTER_NOT_PREFIX}${value}`),
      ]
    : [...included, ...picked.map((value) => `${FILTER_NOT_PREFIX}${value}`)];
}

/**
 * Moves one side's values across `is` ↔ `is not`, preserving the opposite
 * side's values and compatible mode tokens. `FILTER_ANY` stays include-only.
 */
export function flipFilterSide(
  previous: readonly string[],
  side: FilterSide,
): string[] {
  const { included, excluded } = splitExcluded(previous);
  const modes = included.filter((value) => MODE_TOKENS.has(value));
  const pickedIncluded = pickerValues(included);
  if (side === "is") {
    const movable = pickedIncluded.filter((value) => value !== FILTER_ANY);
    if (movable.length === 0) return [...previous];
    const nextExcluded = [...new Set([...excluded, ...movable])];
    const keptModes = modes.filter((token) => token !== FILTER_ALL);
    return [
      ...keptModes,
      ...nextExcluded.map((value) => `${FILTER_NOT_PREFIX}${value}`),
    ];
  }
  if (excluded.length === 0) return [...previous];
  const nextIncluded = [
    ...new Set([
      ...pickedIncluded.filter((value) => value !== FILTER_ANY),
      ...excluded,
    ]),
  ];
  return [...nextIncluded, ...modes];
}

/**
 * A picker change to a value filter, under the Any value rule: picking Any
 * value clears the specific values (it already includes them), and picking
 * anything else clears Any value. No value combines with specific values.
 * Mode tokens (Match all, Include sub-… off) carry through untouched.
 */
function nextPickedValues(
  previous: readonly string[],
  picked: readonly string[],
): string[] {
  const modes = previous.filter((value) => MODE_TOKENS.has(value));
  const added = picked.filter((value) => !previous.includes(value));
  const values = added.includes(FILTER_ANY)
    ? [FILTER_ANY]
    : added.length > 0
      ? picked.filter((value) => value !== FILTER_ANY)
      : [...picked];
  return [...values, ...modes];
}

/** The values a picker shows: every value except the editor's mode tokens. */
const pickerValues = (values: readonly string[]): string[] =>
  values.filter((value) => !MODE_TOKENS.has(value));

/** Sets or clears one mode token in a value list. */
export const withMode = (
  values: readonly string[],
  token: typeof FILTER_ALL | typeof FILTER_EXACT,
  on: boolean,
): string[] => [
  ...values.filter((value) => value !== token),
  ...(on ? [token] : []),
];

function indexFieldsByKey(fields: readonly FilterBarField[]) {
  return new Map(fields.map((field) => [field.key, field]));
}

/** Converts a string key-value record into TanStack column filters. */
export function stringRecordToColumnFilters(
  entries: Readonly<Record<string, string | undefined>>,
): ColumnFiltersState {
  const out: ColumnFiltersState = [];
  for (const [id, value] of Object.entries(entries)) {
    if (value) out.push({ id, value });
  }
  return out;
}

/** Indexes string-valued column filters by column id. */
export function columnFiltersToStringMap(
  columnFilters: ColumnFiltersState,
): Map<string, string | undefined> {
  const out = new Map<string, string | undefined>();
  for (const { id, value } of columnFilters) {
    if (typeof value === "string") out.set(id, value);
  }
  return out;
}

export function filterStateToBarFilters(
  columnFilters: ColumnFiltersState,
  fields: FilterBarField[],
): Filter[] {
  const fieldsByKey = indexFieldsByKey(fields);
  return columnFilters.flatMap((columnFilter) => {
    const field = fieldsByKey.get(columnFilter.id);
    if (!field) return [];
    const values = Array.isArray(columnFilter.value)
      ? columnFilter.value.map(String)
      : columnFilter.value == null || columnFilter.value === ""
        ? []
        : [String(columnFilter.value)];
    if (values.length === 0) return [];
    return [
      {
        id: `ledger-${columnFilter.id}`,
        field: columnFilter.id,
        operator: operatorFor(field),
        values,
      },
    ];
  });
}

function barFiltersToFilterState(
  filters: Filter[],
  fields: FilterBarField[],
): ColumnFiltersState {
  const fieldsByKey = indexFieldsByKey(fields);
  const out: ColumnFiltersState = [];
  for (const filter of filters) {
    const field = fieldsByKey.get(filter.field);
    if (!field) continue;
    const values = filter.values.filter((value) => value !== "");
    if (values.length === 0) continue;
    out.push({
      id: filter.field,
      value: field.type === "multiselect" ? values : values[0],
    });
  }
  return out;
}

export const filterStateKey = (filters: Filter[]): string =>
  JSON.stringify(
    filters
      .map(({ field, operator, values }) => ({ field, operator, values }))
      .sort((left, right) => left.field.localeCompare(right.field)),
  );

export function normalizeBarFilters(
  filters: Filter[],
  fields: FilterBarField[],
) {
  const columnFilters = barFiltersToFilterState(filters, fields);
  return {
    columnFilters,
    externalKey: filterStateKey(filterStateToBarFilters(columnFilters, fields)),
  };
}

/**
 * One filter-bar field from a resolved {@link FilterConfig}. The label is passed in
 * rather than read off the source: a table takes the spec's declared `label`,
 * else the column header; a manifest-only bar takes the spec's label.
 */
export function barFieldFromConfig(
  key: string,
  label: string,
  config: FilterConfig,
  optionHints?: Readonly<Record<string, string>>,
): FilterBarField {
  const type = config.filterType ?? "text";
  const {
    facetCount: _facetCount,
    filterType: _filterType,
    placeholder: _placeholder,
    ...capabilities
  } = config;
  return {
    ...capabilities,
    key,
    description:
      (config.presentation?.filter.supported
        ? config.presentation.filter.description
        : null) ??
      config.presentation?.description ??
      undefined,
    label,
    type,
    valueType: config.valueType ?? valueTypeOf(type, config),
    placeholder: type === "text" ? `Filter ${label.toLowerCase()}…` : undefined,
    options: config.options
      ? config.options.map((option) => ({
          ...option,
          hint: optionHints?.[option.value] ?? option.hint,
        }))
      : undefined,
  };
}

/** A value type for a config that declares none (a hand-built column filter). */
const valueTypeOf = (
  type: FilterBarField["type"],
  config: FilterConfig,
): FilterValueType =>
  config.dateRange
    ? "date"
    : config.numberRange
      ? "number"
      : type === "text"
        ? "text"
        : config.records
          ? "entity"
          : "enum";
