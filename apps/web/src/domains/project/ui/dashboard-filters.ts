import {
  buildFiltersFromManifest,
  type FilterPatch,
  filterGetterFromSearch,
} from "@cubby/schemas/entity-definitions/list-filters";
/**
 * The /projects dashboard scope as manifest filters. The Overview and
 * Analytics slots share `/projects` with the table, so they read the project
 * list's own declared filters — same URL keys (`statuses`/`statusExclude`,
 * `kinds`/`kindExclude`, `locations`/`locationsExclude`, `date`, `completed`/
 * `completionYearExclude`), same saved-view column ids — and map the built
 * filters onto the dashboard's scope input.
 */
import { includeExcludeValues } from "@cubby/schemas/filter-sentinel-fields";
import {
  type ProjectDashboardFilters,
  projectKindSchema,
  projectStatusSchema,
} from "@cubby/schemas/project";

import type { ListSearch } from "~/entity/entity-list/list-slot-types";
import type { FilterSpec } from "~/entity/filter-manifest";
import type { RuntimeFilterOptions } from "~/ui/forms/filter-option-types";

/** The project list filters the dashboard scope carries, in bar order. */
const DASHBOARD_FILTER_COLUMNS = [
  "status",
  "kind",
  "locations",
  "dateRange",
  "completionYear",
] as const;
type DashboardFilterColumn = (typeof DASHBOARD_FILTER_COLUMNS)[number];

/** The kind filter, shown as eye-toggle pills beside the bar. */
export const DASHBOARD_KIND_FILTER = "kind" satisfies DashboardFilterColumn;

/** The value lists read from the server's filter-option rosters. */
export type DashboardRosters = Partial<
  Record<"locations" | "completionYear", readonly string[]>
>;

/**
 * The dashboard's filter specs, picked from the project list's. A calendar
 * year joins the date presets as its own bounds, so the table reads the same
 * link the same way.
 */
export function projectDashboardFilterSpecs(
  entitySpecs: readonly FilterSpec[],
  years: readonly string[] = [],
): FilterSpec[] {
  return DASHBOARD_FILTER_COLUMNS.flatMap((columnId) => {
    const spec = entitySpecs.find(
      (candidate) => candidate.columnId === columnId,
    );
    if (!spec) return [];
    if (columnId !== "dateRange" || years.length === 0) return [spec];
    return [
      {
        ...spec,
        options: [
          ...(spec.options ?? []),
          ...years.map((year) => ({
            value: `${year}-01-01..${year}-12-31`,
            label: year,
          })),
        ],
      },
    ];
  });
}

/** Runtime picklists for the specs that name an `optionsKey`. */
export function dashboardFilterOptions(
  specs: readonly FilterSpec[],
  rosters: DashboardRosters,
): RuntimeFilterOptions {
  return Object.fromEntries(
    specs.flatMap((spec) => {
      const roster =
        spec.columnId === "locations" || spec.columnId === "completionYear"
          ? rosters[spec.columnId]
          : undefined;
      return spec.optionsKey && roster
        ? [[spec.optionsKey, roster.map((value) => ({ value, label: value }))]]
        : [];
    }),
  );
}

const stringList = (value: FilterPatch[string]): string[] | undefined => {
  const values = Array.isArray(value)
    ? value
    : typeof value === "string"
      ? [value]
      : [];
  return values.length ? values : undefined;
};

const nonEmpty = <T>(values: T[]): T[] | undefined =>
  values.length ? values : undefined;

/** A filter's include and exclude lists in the built patch. */
const listSides = (
  specs: readonly FilterSpec[],
  patch: FilterPatch,
  columnId: DashboardFilterColumn,
) => {
  const spec = specs.find((candidate) => candidate.columnId === columnId);
  return {
    include: spec && stringList(patch[spec.field ?? spec.columnId]),
    exclude: spec?.exclude && stringList(patch[spec.exclude.field]),
  };
};

/**
 * An enum filter's sides as the server's lists: unknown values drop, and a
 * link naming only unknown values excludes every value rather than widening
 * to no constraint.
 */
const enumSides = <T extends string>(
  all: readonly T[],
  { include, exclude }: { include?: string[]; exclude?: string[] },
) => {
  const known = (values: string[] | undefined) =>
    values && nonEmpty(includeExcludeValues(all, values, undefined));
  const included = known(include);
  return {
    include: included,
    exclude: include && !included ? [...all] : known(exclude),
  };
};

const YEAR = /^\d{4}$/u;

/**
 * The URL's dashboard filters as the scope input `project.dashboardSummary`
 * and the `project.analytics` report accept. Absent keys are no constraint,
 * so bare `/projects` scopes nothing.
 */
export function projectDashboardScope(
  specs: readonly FilterSpec[],
  search: ListSearch,
): ProjectDashboardFilters {
  const patch = buildFiltersFromManifest(
    specs,
    filterGetterFromSearch(specs, search),
  );
  const status = enumSides(
    projectStatusSchema.options,
    listSides(specs, patch, "status"),
  );
  const kind = enumSides(
    projectKindSchema.options,
    listSides(specs, patch, "kind"),
  );
  const locations = listSides(specs, patch, "locations");
  const completion = listSides(specs, patch, "completionYear");
  const years = (values: string[] | undefined) =>
    values && nonEmpty(values.filter((value) => YEAR.test(value)));
  const bound = (value: FilterPatch[string]) =>
    typeof value === "string" && value ? value : undefined;
  return {
    statusScope: status.include,
    statusScopeExclude: status.exclude,
    kinds: kind.include,
    kindsExclude: kind.exclude,
    locations: locations.include,
    locationsExclude: locations.exclude,
    dateFrom: bound(patch.dateFrom),
    dateTo: bound(patch.dateTo),
    completionYear: years(completion.include),
    completionYearExclude: years(completion.exclude),
  };
}
