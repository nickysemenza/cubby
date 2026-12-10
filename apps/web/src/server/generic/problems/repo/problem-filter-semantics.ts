/**
 * Server/compiler entrypoint for Problem filter semantics.
 *
 * Problem filters compile from the same declared filter descriptors the
 * browser list reads (`filterSpecFromDescriptor`), branded to internal UUIDs
 * because Problems read repositories outside the entity kernel (#2433).
 */
import { scoredEntities } from "@cubby/schemas/data-quality";
import { entitySchema, type Entity } from "@cubby/schemas/entity";
import { filterSpecFromDescriptor } from "@cubby/schemas/entity-definitions/filter-descriptor-spec";
import {
  buildFiltersFromManifest,
  type FilterPatch,
  type FilterSpecCore,
  filterUrlKey,
  multiFilterSpec,
} from "@cubby/schemas/entity-definitions/list-filters";
import type { FilterAssembly } from "@cubby/schemas/entity-definitions/problems/problem-query";
import { generatedEntityListFields } from "@cubby/schemas/entity-list-fields";
import {
  entityInspectorMetadata,
  type EntityInspectorMetadata,
  entityMembership,
  shortcodeEntities,
} from "@cubby/schemas/entity-manifest";
import { parseEntityId } from "@cubby/schemas/identifiers";
import { parseRangeBounds, resolveRelativeDate } from "@cubby/shared";

import {
  resolveExpenseCount,
  resolveVendorPurchases,
} from "~/entity/filter-behavior";
import { householdLocalDate } from "~/lib/household-date";

const entityFilterUrlKeys = (entity: Entity): readonly string[] =>
  generatedEntityListFields[entity].filterUrlKeys;

type FilterDescriptor = EntityInspectorMetadata["filterDescriptors"][number];

/** Named expand rules a Problem compiles: they read no clock. */
const clockFreeExpandRules: Readonly<
  Record<string, (value: string) => FilterPatch>
> = { resolveExpenseCount, resolveVendorPurchases };

/**
 * Declared exception (#2433): these named rules expand a date preset against
 * the VIEWER's clock (`30d`, `ytd`, `week`), so a Problem compiled on the
 * server would drift from its own list link and from the household's day.
 * A Problem spells a date bound as a relative token (`..@today-1d`) instead,
 * which `compileProblemFilters` resolves on the household's day; presence
 * (`has`/`none`) still compiles through the range's declared presence key.
 */
const clockRelativeExpandRules: ReadonlySet<string> = new Set([
  "resolveDateRange",
  "resolveLatestPurchaseDate",
  "resolveVerifiedDate",
  "resolveProductPurchaseDateFilter",
  "resolveProductTaskFilter",
  "resolveTaskDueFilter",
  "resolvePostedDate",
  "resolveCreatedDate",
  "resolveUpdatedDate",
]);

const isShortcodeEntity = entityMembership(shortcodeEntities).has;

const problemRule = (
  descriptor: FilterDescriptor,
): ((value: string) => FilterPatch) | undefined => {
  const ref = descriptor.expandRef;
  if (ref === null || clockRelativeExpandRules.has(ref.export)) return;
  const rule = clockFreeExpandRules[ref.export];
  if (!rule)
    throw new Error(
      `${descriptor.columnId} expands through ${ref.export}, which Problems neither compile nor declare as clock-relative`,
    );
  return rule;
};

const problemSpec = (descriptor: FilterDescriptor): FilterSpecCore => {
  const target = descriptor.brandRef?.entity;
  if (target !== undefined && !isShortcodeEntity(target))
    throw new Error(`${descriptor.columnId} brands unknown entity ${target}`);
  const rule = problemRule(descriptor);
  return filterSpecFromDescriptor(descriptor, {
    ...(target === undefined
      ? {}
      : { brand: (value: string) => parseEntityId(target, value) }),
    ...(rule ? { rule } : {}),
  });
};

const quality: FilterSpecCore = multiFilterSpec({
  columnId: "dataGaps",
  field: "dataGap",
  kind: "multiselect",
});

/**
 * Every declared filter of each entity, compiled for Problems. Every scored
 * entity with a list surface exposes the generated quality-gap filter.
 */
export const problemFilterSpecs: Readonly<
  Record<string, readonly FilterSpecCore[]>
> = Object.fromEntries(
  entitySchema.options.map((entity) => {
    const descriptors: readonly FilterDescriptor[] =
      entityInspectorMetadata[entity].filterDescriptors;
    const declared = descriptors.map(problemSpec);
    const hasQuality =
      scoredEntities.some((key) => key === entity) &&
      entityFilterUrlKeys(entity).includes("dataGaps");
    return [
      entity,
      hasQuality
        ? [...declared.filter((spec) => spec.columnId !== "dataGaps"), quality]
        : declared,
    ] satisfies [Entity, readonly FilterSpecCore[]];
  }),
);

/**
 * The first declared range filter whose preset expands to an empty patch, or
 * undefined when every one resolves.
 *
 * A range spec expands a closed set of preset keys and returns an empty patch
 * for anything else. From a URL that leniency is deliberate — an unknown
 * `?date=` resolves to no bound rather than an error page. From a DECLARATION
 * it is a silent widening: the constraint vanishes and the view reports every
 * row. `unclassifiedExpenses` declared `cost` as the multiselect sentinel
 * `FILTER_NONE` where that expander accepts only `"none"`, and reported 7,450
 * rows against a true count of zero (#785).
 *
 * Exported because the same question has two askers with different reach.
 * {@link compileProblemFilters} asks it at runtime, but only for the Problem-
 * BACKED views it compiles; every other saved view goes straight to
 * `buildFiltersFromManifest`, where an empty patch is an `Object.assign` no-op
 * and the constraint disappears in silence. `view-manifest.unit.test.tsx` asks
 * it of the whole manifest so those are covered too — one predicate, not two.
 */
export function findUnexpandedRangeFilter(
  specs: readonly FilterSpecCore[],
  assembly: FilterAssembly,
): FilterAssembly[number] | undefined {
  const byColumn = new Map(specs.map((spec) => [spec.columnId, spec]));
  return assembly.find(({ id, value }) => {
    const spec = byColumn.get(id);
    if (spec?.kind !== "range") return false;
    const preset = Array.isArray(value) ? value[0] : value;
    if (preset === undefined) return false;
    if (spec.range && parseRangeBounds(preset)) return false;
    const patch = spec.expand?.(preset);
    return !patch || Object.keys(patch).length === 0;
  });
}

/**
 * A Problem assembly's filters through the server-safe semantic registry,
 * exactly as its URL decodes: relative date tokens stay tokens.
 */
export function problemFilterPatch(
  entity: Entity,
  assembly: FilterAssembly,
): FilterPatch {
  const specs = problemFilterSpecs[entity] ?? [];
  const values = new Map(assembly.map(({ id, value }) => [id, value]));
  const byColumn = new Map(specs.map((spec) => [spec.columnId, spec]));
  const unknown = assembly.find(({ id }) => !byColumn.has(id));
  if (unknown) {
    throw new Error(
      `${entity} declares no filter ${unknown.id} for a Problem to compile`,
    );
  }
  const urlKeys = new Set(entityFilterUrlKeys(entity));
  const nonSerializable = assembly.find(({ id }) => {
    const spec = byColumn.get(id);
    return !spec || !urlKeys.has(filterUrlKey(spec));
  });
  if (nonSerializable) {
    throw new Error(
      `Problem filter ${entity}.${nonSerializable.id} has no canonical URL semantic`,
    );
  }
  const unexpanded = findUnexpandedRangeFilter(specs, assembly);
  if (unexpanded) {
    throw new Error(
      `Problem filter ${entity}.${unexpanded.id} declares the range preset ` +
        `"${String(unexpanded.value)}", which expands to nothing — the filter ` +
        "would be dropped and the Problem would match every row.",
    );
  }
  return buildFiltersFromManifest(specs, (columnId) => values.get(columnId));
}

/**
 * A Problem assembly's repository filters. Problems read repositories
 * outside the entity kernel, so their relative date bounds (`@today-1d`)
 * resolve here against the household's `today` (#2415); a declared Problem
 * spells no other value as a token.
 */
export const compileProblemFilters = (
  entity: Entity,
  assembly: FilterAssembly,
  today: string = householdLocalDate(),
): FilterPatch =>
  Object.fromEntries(
    Object.entries(problemFilterPatch(entity, assembly)).map(([key, value]) => [
      key,
      typeof value === "string" ? resolveRelativeDate(value, today) : value,
    ]),
  );
