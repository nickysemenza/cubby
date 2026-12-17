import {
  calendarSourceEntity,
  type EntityCalendarSourceKind,
} from "@cubby/schemas/calendar";
import { multiFilterSpec } from "@cubby/schemas/entity-definitions/list-filters";
import {
  type QueryClient,
  useQueries,
  useQueryClient,
} from "@tanstack/react-query";
import { useMemo } from "react";

import {
  getEntityFilters,
  filterSpecLabel,
  type FilterSpec,
} from "~/entity/filter-manifest";
import { entityMetadata, entityMetadataQueryOptions } from "~/entity/metadata";

import {
  CALENDAR_KINDS_FILTER,
  calendarKinds,
  entityCalendarKinds,
} from "./calendar-search";

export const calendarFilterKey = (
  kind: EntityCalendarSourceKind,
  key: string,
) => `${kind}.${key}`;

export function calendarEntityFilterSpecs(
  queryClient: QueryClient,
  kind: EntityCalendarSourceKind,
): readonly FilterSpec[] {
  const entity = calendarSourceEntity(kind);
  const primary = entityMetadata(queryClient, entity).summary.primarySearch;
  return [
    ...(primary
      ? [
          {
            columnId: primary.key,
            kind: "text" as const,
            placeholder: primary.placeholder,
            label: "Search",
            icon: "search" as const,
          },
        ]
      : []),
    ...getEntityFilters(queryClient, entity),
  ];
}

/** Namespacing changes addresses and labels, never the source's filter rules. */
const calendarFilterSpecs = (
  queryClient: QueryClient,
): readonly FilterSpec[] => [
  multiFilterSpec({
    columnId: CALENDAR_KINDS_FILTER,
    kind: "multiselect",
    label: "Show",
    icon: "kind" as const,
    placeholder: "Filter by item kind...",
    options: calendarKinds.map((kind) => ({
      value: kind,
      label:
        kind === "spending"
          ? "Spending"
          : kind === "event"
            ? "Events"
            : (entityMetadata(queryClient, calendarSourceEntity(kind)).summary
                .plural ??
              entityMetadata(queryClient, calendarSourceEntity(kind)).summary
                .singular),
    })),
  }),
  ...entityCalendarKinds.flatMap((kind) =>
    calendarEntityFilterSpecs(queryClient, kind).map((spec) => ({
      ...spec,
      columnId: calendarFilterKey(kind, spec.columnId),
      urlKey: calendarFilterKey(kind, spec.urlKey ?? spec.columnId),
      exclude: spec.exclude && {
        ...spec.exclude,
        field: calendarFilterKey(kind, spec.exclude.field),
      },
      match: spec.match && { field: calendarFilterKey(kind, spec.match.field) },
      aliasOf: spec.aliasOf ? calendarFilterKey(kind, spec.aliasOf) : undefined,
      subtree: spec.subtree ? calendarFilterKey(kind, spec.subtree) : undefined,
      exclusiveGroup: spec.exclusiveGroup
        ? calendarFilterKey(kind, spec.exclusiveGroup)
        : undefined,
      group:
        kind === "spending"
          ? "Spending"
          : (entityMetadata(queryClient, calendarSourceEntity(kind)).summary
              .plural ?? undefined),
      label: `${kind === "spending" ? "Spending" : entityMetadata(queryClient, calendarSourceEntity(kind)).summary.singular} ${filterSpecLabel(spec).toLowerCase()}`,
    })),
  ),
];

export const calendarScheduleFilterSpecs = (specs: readonly FilterSpec[]) =>
  specs.map((spec) => ({
    ...spec,
    unsupportedReason:
      spec.columnId === CALENDAR_KINDS_FILTER ||
      spec.columnId.startsWith("task.") ||
      spec.columnId.startsWith("planting.")
        ? undefined
        : "Schedule shows only Tasks and Plantings.",
    options:
      spec.columnId === CALENDAR_KINDS_FILTER
        ? spec.options?.filter(
            (option) => option.value === "task" || option.value === "planting",
          )
        : spec.options,
  }));

const calendarMetadataResults = (
  results: readonly { isPending: boolean; error: Error | null }[],
) => ({
  pending: results.some((result) => result.isPending),
  error: results.find((result) => result.error)?.error,
});

/** Non-entity Calendar admits just its declared source slices before compiling filters. */
export function useCalendarMetadata() {
  const state = useQueries({
    queries: entityCalendarKinds.map((kind) =>
      entityMetadataQueryOptions(calendarSourceEntity(kind)),
    ),
    combine: calendarMetadataResults,
  });
  if (state.error) throw state.error;
  return !state.pending;
}

export function useCalendarFilterSpecs() {
  const queryClient = useQueryClient();
  const ready = useCalendarMetadata();
  return useMemo(
    () => (ready ? calendarFilterSpecs(queryClient) : undefined),
    [queryClient, ready],
  );
}
