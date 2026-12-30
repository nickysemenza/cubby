import {
  compileFilterCodec,
  filterGetterFromColumnFilters,
  type FilterSpecCore,
} from "@cubby/schemas/entity-definitions/list-filters";
import {
  FILTER_EXACT,
  FILTER_NONE,
  FILTER_SUBTREE,
  includesSubtree,
} from "@cubby/schemas/filter-sentinel-fields";
import {
  productCategoryShortcode,
  vendorShortcode,
} from "@cubby/schemas/identifiers";
import type {
  ProductVersion,
  ProductVersionGroup,
} from "@cubby/schemas/product-group";

import type { ListSearch } from "~/entity/entity-list/list-slot-types";
import type { PickerOption } from "~/ui/forms/picker-option";

export type VersionsShow = "all" | "onHand" | "missing";
export type VersionsSort = "default" | "lastPaid" | "unitPrice";

function sortVersions(versions: ProductVersion[], sort: VersionsSort) {
  if (sort === "default") return versions;
  return versions.sort((a, b) => {
    if (sort === "lastPaid")
      return (a.lastPaid?.price ?? Infinity) - (b.lastPaid?.price ?? Infinity);
    if (!a.unitPrice) return b.unitPrice ? 1 : 0;
    if (!b.unitPrice) return -1;
    return (
      a.unitPrice.unit.localeCompare(b.unitPrice.unit) ||
      a.unitPrice.price - b.unitPrice.price
    );
  });
}

export type VersionEntry =
  | {
      readonly kind: "group";
      readonly group: ProductVersionGroup;
      readonly shown: number;
      /** Units on hand across the shown versions; null when none is counted. */
      readonly onHandUnits: number | null;
    }
  | {
      readonly kind: "version";
      readonly version: ProductVersion;
      readonly group: ProductVersionGroup;
    };

export interface VersionsSection {
  readonly id: string;
  readonly title: string;
  readonly groupCount: number;
  readonly entries: readonly VersionEntry[];
}

export const versionsShow = (search: ListSearch): VersionsShow =>
  search.versions === "onHand" || search.versions === "missing"
    ? search.versions
    : "all";

const showsVersion = (version: ProductVersion, show: VersionsShow) =>
  show === "all" ||
  (show === "onHand"
    ? (version.onHandUnits ?? 0) > 0
    : version.missing.length > 0);

const onHandTotal = (versions: readonly ProductVersion[]): number | null =>
  versions.reduce<number | null>(
    (sum, { onHandUnits }) =>
      onHandUnits === null ? sum : (sum ?? 0) + onHandUnits,
    null,
  );

interface VersionsFilter {
  readonly show: VersionsShow;
  readonly brandId: string | null;
  readonly sort: VersionsSort;
}

/** Category sections over groups already in reading order, empty ones dropped. */
export function versionsSections(
  groups: readonly ProductVersionGroup[],
  { show, brandId, sort }: VersionsFilter,
): VersionsSection[] {
  const sections = new Map<
    string,
    { id: string; title: string; groupCount: number; entries: VersionEntry[] }
  >();
  for (const group of groups) {
    if (brandId !== null && group.brand.id !== brandId) continue;
    const versions = group.versions.filter((v) => showsVersion(v, show));
    if (versions.length === 0) continue;
    const id = group.category?.id ?? FILTER_NONE;
    const section = sections.get(id) ?? {
      id,
      title: group.category?.name ?? "No category",
      groupCount: 0,
      entries: [],
    };
    sections.set(id, section);
    section.groupCount += 1;
    section.entries.push(
      {
        kind: "group",
        group,
        shown: versions.length,
        onHandUnits: onHandTotal(versions),
      },
      ...sortVersions(versions, sort).map(
        (version) => ({ kind: "version", version, group }) as const,
      ),
    );
  }
  return [...sections.values()];
}

export function versionsBrandOptions(
  groups: readonly ProductVersionGroup[],
): PickerOption[] {
  return [...new Map(groups.map(({ brand }) => [brand.id, brand.name]))]
    .map(([value, label]) => ({ value, label }))
    .sort((a, b) => a.label.localeCompare(b.label));
}

/**
 * The List's single brand and single category carry over; its search and every
 * other filter do not, and `clearOtherFiltersPatch` drops them.
 */
export function analyzeVersionsSearch(
  search: ListSearch,
  filterSpecs: readonly FilterSpecCore[],
) {
  const codec = compileFilterCodec(filterSpecs);
  const decoded = codec.decode(search);
  const single = (
    id: "brandId" | "categoryId",
    schema: typeof vendorShortcode | typeof productCategoryShortcode,
  ): string | null => {
    const value = decoded.find((filter) => filter.id === id)?.value;
    const values = (Array.isArray(value) ? value : [value]).filter(
      (entry) => entry !== FILTER_EXACT && entry !== FILTER_SUBTREE,
    );
    if (id === "categoryId" && values.length === 1 && values[0] === FILTER_NONE)
      return FILTER_NONE;
    const parsed = values.length === 1 ? schema.safeParse(values[0]) : null;
    return parsed?.success ? parsed.data : null;
  };
  const brandId = single("brandId", vendorShortcode);
  const categoryId = single("categoryId", productCategoryShortcode);
  const categoryFilter = decoded.find(({ id }) => id === "categoryId")?.value;
  const includeCategoryDescendants = includesSubtree(
    Array.isArray(categoryFilter) ? categoryFilter : [],
  );
  const kept = new Set([
    ...(brandId ? ["brandId"] : []),
    ...(categoryId ? ["categoryId"] : []),
  ]);
  const hasSearchQuery =
    typeof search.searchQuery === "string" && search.searchQuery.trim() !== "";

  const clearOtherFiltersPatch = {
    ...codec.encode(
      filterGetterFromColumnFilters(decoded.filter(({ id }) => kept.has(id))),
    ),
    searchQuery: undefined,
  };

  return {
    brandId,
    categoryId,
    includeCategoryDescendants,
    hasOtherFilters:
      hasSearchQuery || decoded.some((filter) => !kept.has(filter.id)),
    clearOtherFiltersPatch,
  };
}
