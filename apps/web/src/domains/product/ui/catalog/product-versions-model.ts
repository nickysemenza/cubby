import {
  productCategoryShortcode,
  vendorShortcode,
} from "@cubby/schemas/identifiers";
import type {
  ProductVersion,
  ProductVersionGroup,
} from "@cubby/schemas/product-group";

import type { ListSearch } from "~/entity/entity-list/list-slot-types";
import { compileFilterCodec, type FilterSpecCore } from "~/entity/filters";
import type { PickerOption } from "~/ui/forms/picker-option";

export type VersionsShow = "all" | "onHand" | "missing";

export type VersionEntry =
  | {
      readonly kind: "group";
      readonly group: ProductVersionGroup;
      readonly shown: number;
      /** Units on hand across the shown versions; null when none is counted. */
      readonly onHandUnits: number | null;
    }
  | { readonly kind: "version"; readonly version: ProductVersion };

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
  readonly categoryId: string | null;
}

/** Category sections over groups already in reading order, empty ones dropped. */
export function versionsSections(
  groups: readonly ProductVersionGroup[],
  { show, brandId, categoryId }: VersionsFilter,
): VersionsSection[] {
  const sections = new Map<
    string,
    { id: string; title: string; groupCount: number; entries: VersionEntry[] }
  >();
  for (const group of groups) {
    if (brandId !== null && group.brand.id !== brandId) continue;
    if (categoryId !== null && group.category?.id !== categoryId) continue;
    const versions = group.versions.filter((v) => showsVersion(v, show));
    if (versions.length === 0) continue;
    const id = group.category?.id ?? "none";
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
      ...versions.map((version) => ({ kind: "version", version }) as const),
    );
  }
  return [...sections.values()];
}

/** Brands and categories that have versions, by name. */
export function versionsFilterOptions(groups: readonly ProductVersionGroup[]) {
  const options = (
    picks: readonly ({ id: string; name: string } | null)[],
  ): PickerOption[] =>
    [...new Map(picks.flatMap((p) => (p ? [[p.id, p.name] as const] : [])))]
      .map(([value, label]) => ({ value, label }))
      .sort((a, b) => a.label.localeCompare(b.label));
  return {
    brands: options(groups.map((group) => group.brand)),
    categories: options(groups.map((group) => group.category)),
  };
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
    const values = Array.isArray(value) ? value : [value];
    const parsed = values.length === 1 ? schema.safeParse(values[0]) : null;
    return parsed?.success ? parsed.data : null;
  };
  const brandId = single("brandId", vendorShortcode);
  const categoryId = single("categoryId", productCategoryShortcode);
  const kept = new Set([
    ...(brandId ? ["brandId"] : []),
    ...(categoryId ? ["categoryId"] : []),
  ]);
  const hasSearchQuery =
    typeof search.searchQuery === "string" && search.searchQuery.trim() !== "";

  const clearOtherFiltersPatch: Record<string, string | undefined> = {
    searchQuery: undefined,
  };
  for (const key of codec.keys) {
    if (key in search) clearOtherFiltersPatch[key] = undefined;
  }
  if (brandId) clearOtherFiltersPatch.brandId = brandId;
  if (categoryId) clearOtherFiltersPatch.category = categoryId;

  return {
    brandId,
    categoryId,
    hasOtherFilters:
      hasSearchQuery || decoded.some((filter) => !kept.has(filter.id)),
    clearOtherFiltersPatch,
  };
}
