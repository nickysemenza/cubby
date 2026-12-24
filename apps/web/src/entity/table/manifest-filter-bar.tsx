import type { ColumnFiltersState } from "@tanstack/react-table";
import { cn } from "cn";
import { useCallback, useMemo } from "react";
import { z } from "zod";

import type { ListSearch } from "~/entity/entity-list/list-slot-types";
import {
  type FilterSpec,
  manifestFilterFields,
} from "~/entity/filter-manifest";
import {
  clearedFiltersParam,
  decodeFilters,
  encodeFilters,
  FILTERS_KEY,
  resolveOpeningFilters,
} from "~/entity/filters";
import { FilterBar } from "~/ui/data-ink/table/filter-bar";
import { filterStateToBarFilters } from "~/ui/data-ink/table/filter-bar-core";
import { useFilterBarDraft } from "~/ui/data-ink/table/use-filter-bar-draft";
import type { RuntimeFilterOptions } from "~/ui/forms/filter-option-types";

interface ManifestFilterBarProps {
  specs: readonly FilterSpec[];
  /** Runtime picklists keyed by each spec's `optionsKey`. */
  filterOptions?: RuntimeFilterOptions;
  /** Current route search params. */
  search: ListSearch;
  /** The list's declared default, for a page that opens on it. */
  initialFilter?: ColumnFiltersState;
  onSearchChange: (params: Record<string, string | undefined>) => void;
  className?: string;
}

/**
 * The URL-backed manifest filter bar, for a page with no table under it.
 *
 * `LedgerFilters` is the table-backed twin; both render the same
 * `FilterBar` over `useFilterBarDraft`, so they cannot drift in chrome,
 * debounce behavior, or reconciliation. The only difference is where state
 * lives — column filters there, search params here.
 *
 * `decodeFilters` is the ONLY reader of URL state, which is also what
 * `filterGetterFromSearch` uses to build the operation input: the bar and the query
 * therefore cannot disagree about what the URL says.
 */
export function ManifestFilterBar({
  specs,
  filterOptions,
  search,
  initialFilter = NO_INITIAL_FILTER,
  onSearchChange,
  className,
}: ManifestFilterBarProps) {
  const fields = useMemo(
    () =>
      manifestFilterFields(specs, filterOptions).map((field) => ({
        ...field,
        unsupportedReason: specs.find((spec) => spec.columnId === field.key)
          ?.unsupportedReason,
      })),
    [specs, filterOptions],
  );
  const externalFilters = useMemo(
    () =>
      filterStateToBarFilters(
        resolveOpeningFilters(
          decodeFilters(specs, search),
          search,
          initialFilter,
        ),
        fields,
      ),
    [specs, search, initialFilter, fields],
  );
  const commit = useCallback(
    (columnFilters: ColumnFiltersState) =>
      // `encodeFilters` emits `undefined` (never "") for a cleared key, which
      // is what `stripSearchParams` needs to drop it from the URL entirely.
      onSearchChange({
        ...encodeFilters(specs, (columnId) =>
          (() => {
            const parsed = filterValueSchema.safeParse(
              columnFilters.find((filter) => filter.id === columnId)?.value,
            );
            return parsed.success ? parsed.data : undefined;
          })(),
        ),
        ...(initialFilter.length > 0 && {
          [FILTERS_KEY]: clearedFiltersParam(columnFilters, initialFilter),
        }),
      }),
    [initialFilter, onSearchChange, specs],
  );
  const { draftFilters, handleChange } = useFilterBarDraft({
    externalFilters,
    fields,
    commit,
  });

  if (fields.length === 0) return null;

  return (
    <FilterBar
      filters={draftFilters}
      fields={fields}
      onChange={handleChange}
      className={cn("min-w-0", className)}
    />
  );
}

const NO_INITIAL_FILTER: ColumnFiltersState = [];

const filterValueSchema = z.union([z.string(), z.array(z.string())]).optional();
