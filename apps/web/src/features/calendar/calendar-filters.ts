import {
  type CalendarFiltersInput,
  type CalendarSourceKind,
} from "@cubby/schemas/calendar";
import { includeExcludeValues } from "@cubby/schemas/filter-sentinel-fields";
import type { QueryClient } from "@tanstack/react-query";

import {
  buildFiltersFromManifest,
  compileFilterCodec,
  filterGetterFromSearch,
} from "~/entity/filters";

import {
  calendarEntityFilterSpecs,
  calendarFilterKey,
} from "./calendar-filter-specs";
import { calendarKinds, calendarKindsFilterCore } from "./calendar-search";

export type CalendarFilters = CalendarFiltersInput;

export function buildCalendarFilters(
  queryClient: QueryClient,
  search: import("~/entity/entity-list/list-slot-types").ListSearch,
): CalendarFilters {
  const filters = Object.fromEntries(
    calendarKinds.flatMap((kind) => {
      const specs = calendarEntityFilterSpecs(queryClient, kind);
      const sourceSearch = Object.fromEntries(
        compileFilterCodec(specs).keys.map((key) => [
          key,
          search[calendarFilterKey(kind, key)],
        ]),
      );
      const values = buildFiltersFromManifest(
        specs,
        filterGetterFromSearch(specs, sourceSearch),
      );
      return Object.values(values).some((value) => value !== undefined)
        ? [[kind, values]]
        : [];
    }),
  );
  const kindSpecs = [calendarKindsFilterCore];
  const kindSides = buildFiltersFromManifest(
    kindSpecs,
    filterGetterFromSearch(kindSpecs, search),
  );
  const kinds = calendarKindList(kindSides.kinds);
  // A link naming only unknown kinds still asked for a narrowing; reading it
  // as "no constraint" would widen it to every kind.
  const unmatched = kindSides.kinds !== undefined && kinds === undefined;
  return {
    kinds,
    kindsExclude: unmatched
      ? calendarKindList(calendarKinds)
      : calendarKindList(kindSides.kindsExclude),
    filters,
  };
}

/** A URL kind side as the server's nonempty list: unknown kinds drop, an
 * emptied side is absent. */
const calendarKindList = (
  value: unknown,
): [CalendarSourceKind, ...CalendarSourceKind[]] | undefined => {
  const kinds = includeExcludeValues(
    calendarKinds,
    Array.isArray(value) ? value : [],
    undefined,
  );
  return kinds.length ? [kinds[0]!, ...kinds.slice(1)] : undefined;
};
