import type { Entity } from "@cubby/schemas/entity";
import {
  entityMembership,
  shortcodeEntities,
} from "@cubby/schemas/entity-manifest";
import { FILTER_ANY, FILTER_NONE } from "@cubby/schemas/filter-sentinel-fields";
import { CURRENT_MEMBER_FILTER } from "@cubby/schemas/values/filter";
import { parseShortcode } from "@cubby/schemas/values/shortcode";
import { useQueryClient } from "@tanstack/react-query";
import type { ColumnFiltersState, RowData } from "@tanstack/react-table";
import { cn } from "cn";
import { useMemo, type MouseEvent } from "react";

import type { ListFacet } from "~/contracts/entity-list.contract";
import { MemberAvatar } from "~/entity/components/member-avatar";
import { useMemberToneLookup } from "~/entity/components/member-full-name";
import {
  getEntityFilters,
  manifestFilterFields,
} from "~/entity/filter-manifest";
import { useEntityOptions } from "~/entity/hooks/use-entity-options";
import {
  useListQuery,
  useFilterFacets,
} from "~/entity/table/list-query-context";
import { authClient } from "~/lib/auth-client";
import { formatCount } from "~/lib/number-format";
import type { FilterBarField } from "~/ui/data-ink/table/filter-bar-core";
import type { CubbyTable as Table } from "~/ui/data-ink/table/table-features";
import { OptionGlyph, optionGlyphName } from "~/ui/domain/option-glyph";
import type { RuntimeFilterOptions } from "~/ui/forms/filter-option-types";

interface TableTriageStripConfig {
  readonly field: string;
  readonly secondaryField: string | null;
}

const MAX_STRIP_OPTIONS = 8;
const shortcodeEntitySet = entityMembership(shortcodeEntities);
const EXCLUDED_META_VALUES = new Set<string>([
  FILTER_NONE,
  FILTER_ANY,
  CURRENT_MEMBER_FILTER,
]);

const bareCode = (value: string) => parseShortcode(value)?.shortcode ?? value;

function readActiveValues(
  filters: ColumnFiltersState,
  fieldId: string,
): string[] {
  const entry = filters.find((filter) => filter.id === fieldId);
  if (!entry || entry.value == null) return [];
  if (Array.isArray(entry.value)) {
    return entry.value.filter(
      (item): item is string => typeof item === "string",
    );
  }
  return typeof entry.value === "string" && entry.value.length > 0
    ? [entry.value]
    : [];
}

function expandCurrentMember(
  values: readonly string[],
  selfShortcode: string | undefined,
): string[] {
  if (!selfShortcode) return [...values];
  const expanded = values.map((item) =>
    item === CURRENT_MEMBER_FILTER ? selfShortcode : item,
  );
  return [...new Set(expanded)];
}

function nextColumnFilters(
  filters: ColumnFiltersState,
  fieldId: string,
  nextValues: readonly string[],
  isMultiselect: boolean,
): ColumnFiltersState {
  const rest = filters.filter((filter) => filter.id !== fieldId);
  if (nextValues.length === 0) return rest;
  if (!isMultiselect) {
    return [...rest, { id: fieldId, value: nextValues[0] }];
  }
  return [...rest, { id: fieldId, value: [...nextValues] }];
}

function toggleValue(
  active: readonly string[],
  value: string,
  multiSelect: boolean,
  selfShortcode: string | undefined,
): string[] {
  const normalized = expandCurrentMember(active, selfShortcode);
  if (value === FILTER_NONE) {
    return normalized.length === 1 && normalized[0] === FILTER_NONE
      ? []
      : [FILTER_NONE];
  }
  const withoutNone = normalized.filter((item) => item !== FILTER_NONE);
  if (multiSelect) {
    const key = bareCode(value);
    const has = withoutNone.some((item) => bareCode(item) === key);
    return has
      ? withoutNone.filter((item) => bareCode(item) !== key)
      : [...withoutNone, value];
  }
  const [sole] = withoutNone;
  return sole !== undefined &&
    withoutNone.length === 1 &&
    bareCode(sole) === bareCode(value) &&
    normalized.length === 1
    ? []
    : [value];
}

interface StripBucket {
  value: string;
  label: string;
  count: number;
  isNone: boolean;
  isPerson: boolean;
  glyph: string | null;
}

function tallyFacetCounts(facet: Extract<ListFacet, { kind: "values" }>) {
  const counts = new Map<string, number>();
  let total = 0;
  for (const option of facet.options) {
    const key =
      option.value === FILTER_NONE ? FILTER_NONE : bareCode(option.value);
    counts.set(key, (counts.get(key) ?? 0) + option.count);
    total += option.count;
  }
  return { counts, total };
}

function collectDeclaredBuckets(
  declaredOptions: NonNullable<FilterBarField["options"]>,
  counts: ReadonlyMap<string, number>,
  activeSet: ReadonlySet<string>,
  isPersonField: boolean,
  referenceLabels: ReadonlyMap<string, string>,
): { buckets: StripBucket[]; seen: Set<string> } {
  const buckets: StripBucket[] = [];
  const seen = new Set<string>();
  for (const opt of declaredOptions) {
    const key = bareCode(opt.value);
    if (seen.has(key)) continue;
    const count = counts.get(key) ?? 0;
    if (count === 0 && !activeSet.has(key)) continue;
    seen.add(key);
    buckets.push({
      value: opt.value,
      label: referenceLabels.get(key) ?? opt.label,
      count,
      isNone: false,
      isPerson: isPersonField && parseShortcode(opt.value) !== null,
      glyph: opt.glyph ?? null,
    });
  }
  return { buckets, seen };
}

function collectExtraBuckets(
  counts: ReadonlyMap<string, number>,
  seen: ReadonlySet<string>,
  activeSet: ReadonlySet<string>,
  declaredByKey: ReadonlyMap<
    string,
    NonNullable<FilterBarField["options"]>[number]
  >,
  isPersonField: boolean,
  referenceLabels: ReadonlyMap<string, string>,
  requireResolvedLabel: boolean,
): StripBucket[] {
  const extras = [...counts.entries()]
    .filter(
      ([key, count]) =>
        key !== FILTER_NONE &&
        !seen.has(key) &&
        (count > 0 || activeSet.has(key)),
    )
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  const out: StripBucket[] = [];
  for (const [key, count] of extras) {
    const declared = declaredByKey.get(key);
    const label = referenceLabels.get(key) ?? declared?.label;
    if (!label && requireResolvedLabel) continue;
    out.push({
      value: key,
      label: label ?? key,
      count,
      isNone: false,
      isPerson: isPersonField && parseShortcode(key) !== null,
      glyph: declared?.glyph ?? null,
    });
  }
  return out;
}

function buildBuckets(
  field: FilterBarField | undefined,
  facet: ListFacet | undefined,
  active: readonly string[],
  isPersonField: boolean,
  referenceLabels: ReadonlyMap<string, string>,
  requireResolvedLabel: boolean,
): { buckets: StripBucket[]; total: number; nonZeroCount: number } {
  if (!facet || facet.kind !== "values") {
    return { buckets: [], total: 0, nonZeroCount: 0 };
  }
  const activeSet = new Set(active.map(bareCode));
  const { counts, total } = tallyFacetCounts(facet);
  const declaredOptions = (field?.options ?? []).filter(
    (opt) => !EXCLUDED_META_VALUES.has(opt.value),
  );
  const declaredByKey = new Map(
    declaredOptions.map((opt) => [bareCode(opt.value), opt]),
  );

  const { buckets: declaredBuckets, seen } = collectDeclaredBuckets(
    declaredOptions,
    counts,
    activeSet,
    isPersonField,
    referenceLabels,
  );
  const extraBuckets = collectExtraBuckets(
    counts,
    seen,
    activeSet,
    declaredByKey,
    isPersonField,
    referenceLabels,
    requireResolvedLabel,
  );

  const capped = [...declaredBuckets, ...extraBuckets].slice(
    0,
    MAX_STRIP_OPTIONS,
  );
  const noneCount = counts.get(FILTER_NONE) ?? 0;
  if (noneCount > 0 || activeSet.has(FILTER_NONE)) {
    capped.push({
      value: FILTER_NONE,
      label: isPersonField ? "Unknown" : "None",
      count: noneCount,
      isNone: true,
      isPerson: isPersonField,
      glyph: null,
    });
  }

  const nonZeroCount = capped.filter((bucket) => bucket.count > 0).length;
  return { buckets: capped, total, nonZeroCount };
}

function StripPill({
  label,
  count,
  pressed,
  isPerson,
  isNone,
  value,
  glyph,
  onClick,
}: {
  label: string;
  count: number;
  pressed: boolean;
  isPerson: boolean;
  isNone: boolean;
  value?: string;
  glyph?: string | null;
  onClick: (event: MouseEvent<HTMLButtonElement>) => void;
}) {
  const glyphName = optionGlyphName(glyph);
  return (
    <button
      type="button"
      aria-pressed={pressed}
      onClick={onClick}
      className={cn(
        "inline-flex h-7 shrink-0 items-center gap-1.5 rounded-control border px-2 text-xs transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring",
        pressed
          ? "border-border bg-sheet font-medium text-foreground shadow-sheet"
          : "border-transparent bg-transparent text-muted-foreground hover:bg-fill-1 hover:text-foreground",
      )}
    >
      {isPerson && !isNone && value ? (
        <MemberAvatar ledgerPartyId={value} name={label} size="compact" />
      ) : isPerson && isNone ? (
        <span
          aria-hidden
          className="inline-block size-3.5 shrink-0 rounded-full border border-dashed border-hairline-strong"
        />
      ) : glyphName ? (
        <OptionGlyph name={glyphName} />
      ) : null}
      <span className="truncate">{label}</span>
      <span className="font-mono text-2xs text-muted-foreground tabular-nums">
        {formatCount(count)}
      </span>
    </button>
  );
}

interface TriageSliceState {
  fieldId: string;
  label: string;
  active: string[];
  activeSet: ReadonlySet<string>;
  isMulti: boolean;
  buckets: StripBucket[];
  total: number;
  visible: boolean;
}

function useTriageSlice({
  fieldId,
  specs,
  manifestFields,
  facets,
  filters,
  selfShortcode,
}: {
  fieldId: string | null;
  specs: ReturnType<typeof getEntityFilters>;
  manifestFields: FilterBarField[];
  facets: ReadonlyMap<string, ListFacet>;
  filters: ColumnFiltersState;
  selfShortcode: string | undefined;
}): TriageSliceState | null {
  const spec = fieldId
    ? specs.find((candidate) => candidate.columnId === fieldId)
    : undefined;
  const field = fieldId
    ? manifestFields.find((candidate) => candidate.key === fieldId)
    : undefined;
  const active = useMemo(
    () => (fieldId ? readActiveValues(filters, fieldId) : []),
    [filters, fieldId],
  );
  const expandedActive = useMemo(
    () => expandCurrentMember(active, selfShortcode),
    [active, selfShortcode],
  );
  const refEntity =
    spec?.referenceEntity && shortcodeEntitySet.has(spec.referenceEntity)
      ? spec.referenceEntity
      : null;
  const facet = fieldId ? facets.get(fieldId) : undefined;
  const refOptions = useEntityOptions(refEntity ?? "ledgerParty", {
    enabled:
      refEntity !== null &&
      facet?.kind === "values" &&
      facet.options.length > 0,
  });
  const refLabels = useMemo(
    () =>
      new Map(
        refOptions.items.map((option) => [bareCode(option.id), option.label]),
      ),
    [refOptions.items],
  );
  const isPerson = spec?.referenceEntity === "ledgerParty";
  const built = useMemo(
    () =>
      fieldId
        ? buildBuckets(
            field,
            facet,
            expandedActive,
            isPerson,
            refLabels,
            refEntity !== null,
          )
        : { buckets: [], total: 0, nonZeroCount: 0 },
    [fieldId, field, facet, expandedActive, isPerson, refLabels, refEntity],
  );
  if (!fieldId) return null;
  return {
    fieldId,
    label: field?.label ?? fieldId,
    active,
    activeSet: new Set(expandedActive.map(bareCode)),
    isMulti: field?.type === "multiselect",
    buckets: built.buckets,
    total: built.total,
    visible: built.nonZeroCount >= 2 || active.length > 0,
  };
}

function TriageSliceGroup({
  slice,
  allLabel,
  className,
  selfShortcode,
  onSelect,
}: {
  slice: TriageSliceState;
  allLabel: string;
  className?: string;
  selfShortcode: string | undefined;
  onSelect: (next: readonly string[]) => void;
}) {
  return (
    <fieldset
      aria-label={`Filter by ${slice.label}`}
      className={cn(
        "m-0 flex min-w-0 items-center gap-1 overflow-x-auto border-0 p-0",
        className,
      )}
    >
      <StripPill
        label={allLabel}
        count={slice.total}
        pressed={slice.active.length === 0}
        isPerson={false}
        isNone={false}
        onClick={() => onSelect([])}
      />
      {slice.buckets.map((bucket) => {
        const key = bucket.isNone ? FILTER_NONE : bareCode(bucket.value);
        return (
          <StripPill
            key={bucket.value}
            value={bucket.value}
            label={bucket.label}
            count={bucket.count}
            pressed={slice.activeSet.has(key)}
            isPerson={bucket.isPerson}
            isNone={bucket.isNone}
            glyph={bucket.glyph}
            onClick={(event) =>
              onSelect(
                toggleValue(
                  slice.active,
                  bucket.value,
                  slice.isMulti &&
                    (event.shiftKey || event.metaKey || event.altKey),
                  selfShortcode,
                ),
              )
            }
          />
        );
      })}
    </fieldset>
  );
}

/**
 * Generic facet-driven quick-slice strip rendered above any entity list table.
 * Reads live disjunctive counts from `entityList.facetCounts` and writes the
 * table's standard TanStack column filters so URL state and FilterBar stay one.
 */
export function TableTriageStrip<TData extends RowData>({
  entity,
  table,
  config,
  filterOptions,
}: {
  entity: Entity;
  table: Table<TData>;
  config: TableTriageStripConfig;
  filterOptions?: RuntimeFilterOptions;
}) {
  const queryClient = useQueryClient();
  const query = useListQuery(entity);
  const session = authClient.useSession();
  const memberToneLookup = useMemberToneLookup();
  const selfShortcode = session.data?.user
    ? memberToneLookup(session.data.user)
    : undefined;
  const facetIds = useMemo(
    () =>
      config.secondaryField
        ? [config.field, config.secondaryField]
        : [config.field],
    [config.field, config.secondaryField],
  );
  const facets = useFilterFacets(query, facetIds);

  const specs = useMemo(
    () => getEntityFilters(queryClient, entity),
    [queryClient, entity],
  );
  const manifestFields = useMemo(
    () => manifestFilterFields(specs, filterOptions),
    [specs, filterOptions],
  );
  const filters = table.state.columnFilters;

  const primary = useTriageSlice({
    fieldId: config.field,
    specs,
    manifestFields,
    facets,
    filters,
    selfShortcode,
  });
  const secondary = useTriageSlice({
    fieldId: config.secondaryField,
    specs,
    manifestFields,
    facets,
    filters,
    selfShortcode,
  });

  // Stay quiet when a list has fewer than two populated slices and nothing active.
  if (!primary?.visible && !secondary?.visible) return null;

  const updateSlice = (slice: TriageSliceState, next: readonly string[]) => {
    table.setColumnFilters(
      nextColumnFilters(filters, slice.fieldId, next, slice.isMulti),
    );
  };

  return (
    <div
      data-table-triage-strip={config.field}
      className="flex min-w-0 flex-wrap items-center justify-between gap-2 border-b border-border bg-well px-2 py-1 md:px-4"
    >
      {primary?.visible && (
        <TriageSliceGroup
          slice={primary}
          allLabel="All"
          selfShortcode={selfShortcode}
          onSelect={(next) => updateSlice(primary, next)}
        />
      )}
      {secondary?.visible && (
        <TriageSliceGroup
          slice={secondary}
          allLabel="Any"
          className="ms-auto"
          selfShortcode={selfShortcode}
          onSelect={(next) => updateSlice(secondary, next)}
        />
      )}
    </div>
  );
}
