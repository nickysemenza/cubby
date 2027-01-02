import {
  calendarSourceEntity,
  type CalendarFiltersInput,
  type CalendarRangeInput,
  type CalendarMemberFilterValue,
  type CalendarSourceKind,
  type EntityCalendarSourceKind,
  calendarMemberFilterValue,
} from "@cubby/schemas/calendar";
import {
  buildFiltersFromManifest,
  compileFilterCodec,
  filterGetterFromSearch,
  type FilterSpecCore,
} from "@cubby/schemas/entity-definitions/list-filters";
import { includeExcludeValues } from "@cubby/schemas/filter-sentinel-fields";
import type { OrderScope } from "@cubby/schemas/values/filter";
import type { QueryClient } from "@tanstack/react-query";

import { getEntityFilterCores } from "~/entity/filter-specs-core";
import { entityMetadata } from "~/entity/metadata";

import {
  calendarFilterKey,
  calendarKinds,
  entityCalendarKinds,
  calendarKindsFilterCore,
  calendarMembersFilterCore,
} from "./calendar-search";

export function withCalendarEntityPrimarySearch<T>(
  queryClient: QueryClient,
  kind: EntityCalendarSourceKind,
  buildPrimary: (primary: {
    columnId: string;
    kind: "text";
    placeholder: string;
  }) => T,
  getSpecs: (
    queryClient: QueryClient,
    entity: ReturnType<typeof calendarSourceEntity>,
  ) => readonly T[],
): readonly T[] {
  const entity = calendarSourceEntity(kind);
  const primary = entityMetadata(queryClient, entity).summary.primarySearch;
  return [
    ...(primary
      ? [
          buildPrimary({
            columnId: primary.key,
            kind: "text",
            placeholder: primary.placeholder,
          }),
        ]
      : []),
    ...getSpecs(queryClient, entity),
  ];
}

function calendarEntityFilterCores(
  queryClient: QueryClient,
  kind: EntityCalendarSourceKind,
): readonly FilterSpecCore[] {
  return withCalendarEntityPrimarySearch(
    queryClient,
    kind,
    ({ columnId, kind: specKind }) => ({ columnId, kind: specKind }),
    getEntityFilterCores,
  );
}

export type CalendarFilters = CalendarFiltersInput &
  Pick<
    CalendarRangeInput,
    "calendars" | "calendarsExclude" | "includeTimed" | "includeRecurring"
  >;

function calendarSourceIds(value: unknown): [string, ...string[]] | undefined {
  if (typeof value !== "string") return undefined;
  const [first, ...rest] = new Set(value.split(",").filter(Boolean));
  return first ? [first, ...rest] : undefined;
}

export function buildCalendarFilters(
  queryClient: QueryClient,
  search: import("~/entity/entity-list/list-slot-types").ListSearch,
): CalendarFilters {
  const keys = Object.keys(search).filter((key) => search[key] !== undefined);
  const filters = Object.fromEntries(
    entityCalendarKinds.flatMap((kind) => {
      if (!keys.some((key) => key.startsWith(calendarFilterKey(kind, ""))))
        return [];
      const specs = calendarEntityFilterCores(queryClient, kind);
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
    filterGetterFromSearch(
      topSpecs,
      search.period === "schedule" &&
        (search.scheduleKinds || search.scheduleKindsExclude)
        ? {
            ...search,
            kinds: search.scheduleKinds,
            kindsExclude: search.scheduleKindsExclude,
          }
        : search,
    ),
  );
  const kinds = calendarKindList(topSides.kinds);
  const members = calendarMemberList(topSides.members);
  const membersExclude = calendarMemberList(topSides.membersExclude);
  const hasMembers = Boolean(members?.length || membersExclude?.length);
  const orders: OrderScope | undefined = hasMembers
    ? undefined
    : search.orders === "everyone"
      ? "everyone"
      : "mine";
  // A link naming only unknown kinds still asked for a narrowing; reading it
  // as "no constraint" would widen it to every kind.
  const unmatched = topSides.kinds !== undefined && kinds === undefined;
  return {
    kinds,
    kindsExclude: unmatched
      ? calendarKindList(calendarKinds)
      : calendarKindList(topSides.kindsExclude),
    members,
    membersExclude,
    orders,
    calendars: calendarSourceIds(search.calendars),
    calendarsExclude: calendarSourceIds(search.calendarsExclude),
    includeTimed: search.timed === undefined ? undefined : search.timed === "1",
    includeRecurring: search.hideRecurring === "1" ? false : undefined,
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
