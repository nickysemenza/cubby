import type {
  EntityCalendarItemKind,
  EntityCalendarSourceKind,
} from "@cubby/schemas/calendar";
import { calendarSourceEntity } from "@cubby/schemas/calendar";
import { useQueryClient } from "@tanstack/react-query";
import { useCallback, useMemo } from "react";

import { useRepeatMeals } from "~/domains/meal/ui/copy-meals";
import type { ListSlotProps } from "~/entity/entity-list/list-slot-types";
import {
  buildFiltersFromManifest,
  decodeFilters,
  filterGetterFromColumnFilters,
  resolveOpeningFilters,
} from "~/entity/filters";
import { useDeferredReferenceFilterOptions } from "~/entity/hooks/use-deferred-reference-filter-options";
import { entityMetadata, useEntityMetadata } from "~/entity/metadata";
import { ManifestFilterBar } from "~/entity/table/manifest-filter-bar";
import { useIsMobile } from "~/lib/hooks/use-mobile";
import { CopyIcon } from "~/ui/icons/copy.gen";

import { calendarEntityFilterSpecs } from "./calendar-filter-specs";
import { defaultCalendarPeriod } from "./calendar-period";
import { calendarPeriodParam, calendarDateParam } from "./calendar-search";
import { UnifiedCalendar } from "./unified-calendar";

const REPLACE = { replace: true } as const;

export function entityCalendar(kind: EntityCalendarItemKind) {
  const source: EntityCalendarSourceKind =
    kind === "expense" || kind === "purchase" ? "spending" : kind;
  const kinds: EntityCalendarSourceKind[] = [source];
  return function EntityCalendar({ search, navigate }: ListSlotProps) {
    const queryClient = useQueryClient();
    useEntityMetadata(calendarSourceEntity(source));
    const specs = useMemo(
      () => calendarEntityFilterSpecs(queryClient, source),
      [queryClient],
    );
    // Opens on the same default as the entity's other list views.
    const { initialFilter } = entityMetadata(
      queryClient,
      calendarSourceEntity(source),
    ).summary.list;
    const isMobile = useIsMobile();
    const defaultPeriod = defaultCalendarPeriod(isMobile);
    const period = calendarPeriodParam.parse(search.period) ?? defaultPeriod;
    const filterOptions = useDeferredReferenceFilterOptions(
      calendarSourceEntity(source),
    );
    const filters = useMemo(
      () => ({
        filters: {
          [source]: buildFiltersFromManifest(
            specs,
            filterGetterFromColumnFilters(
              resolveOpeningFilters(
                decodeFilters(specs, search),
                search,
                initialFilter,
              ),
            ),
          ),
        },
      }),
      [initialFilter, search, specs],
    );
    const onSearchChange = useCallback(
      (patch: Record<string, string | undefined>) => navigate(patch, REPLACE),
      [navigate],
    );
    const { pending: repeating, repeatLastWeek } = useRepeatMeals();
    return (
      <UnifiedCalendar
        period={period}
        date={calendarDateParam.parse(search.calendarDate)}
        lockedKinds={kinds}
        filters={filters}
        filterBar={() => (
          <ManifestFilterBar
            specs={specs}
            search={search}
            initialFilter={initialFilter}
            filterOptions={filterOptions}
            onSearchChange={onSearchChange}
          />
        )}
        menuItems={
          kind === "meal" && period === "week"
            ? (range) => [
                {
                  key: "repeat-last-week",
                  label: "Repeat last week's meals",
                  icon: CopyIcon,
                  disabled: repeating,
                  onSelect: () => repeatLastWeek(range.startDate),
                },
              ]
            : undefined
        }
        onPeriodChange={(next) =>
          navigate(
            { period: next === defaultPeriod ? undefined : next },
            REPLACE,
          )
        }
        onDateChange={(next) => navigate({ calendarDate: next }, REPLACE)}
      />
    );
  };
}
