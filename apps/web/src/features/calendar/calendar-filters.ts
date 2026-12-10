import {
  type CalendarFiltersInput,
  type CalendarMemberFilterValue,
  type CalendarSourceKind,
  calendarMemberFilterValue,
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
import {
  calendarKinds,
  calendarKindsFilterCore,
  calendarMembersFilterCore,
} from "./calendar-search";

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
  const topSpecs = [calendarKindsFilterCore, calendarMembersFilterCore];
  const topSides = buildFiltersFromManifest(
    topSpecs,
    filterGetterFromSearch(topSpecs, search),
  );
  const kinds = calendarKindList(topSides.kinds);
  // A link naming only unknown kinds still asked for a narrowing; reading it
  // as "no constraint" would widen it to every kind.
  const unmatched = topSides.kinds !== undefined && kinds === undefined;
  return {
    kinds,
    kindsExclude: unmatched
      ? calendarKindList(calendarKinds)
      : calendarKindList(topSides.kindsExclude),
    members: calendarMemberList(topSides.members),
    membersExclude: calendarMemberList(topSides.membersExclude),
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

const calendarMemberList = (
  value: unknown,
): [CalendarMemberFilterValue, ...CalendarMemberFilterValue[]] | undefined => {
  if (!Array.isArray(value)) return undefined;
  const members: CalendarMemberFilterValue[] = [];
  for (const item of value) {
    const parsed = calendarMemberFilterValue.safeParse(item);
    if (parsed.success && !members.includes(parsed.data)) {
      members.push(parsed.data);
    }
  }
  return members.length ? [members[0]!, ...members.slice(1)] : undefined;
};
