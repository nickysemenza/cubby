import type {
  EntityCalendarItemKind,
  EntityCalendarSourceKind,
} from "@cubby/schemas/calendar";
import { calendarSourceEntity } from "@cubby/schemas/calendar";
import { useQueryClient } from "@tanstack/react-query";
import { useCallback, useMemo } from "react";

import { calendarEntityFilterSpecs } from "~/domains/calendar/ui/calendar-filter-specs";
import { DEFAULT_CALENDAR_PERIOD } from "~/domains/calendar/ui/calendar-period";
import {
  calendarPeriodParam,
  calendarDateParam,
} from "~/domains/calendar/ui/calendar-search";
import { UnifiedCalendar } from "~/domains/calendar/ui/unified-calendar";
import type { ListSlotProps } from "~/entity/entity-list/list-slot-types";
import {
  buildFiltersFromManifest,
  filterGetterFromSearch,
} from "~/entity/filters";
import { useDeferredReferenceFilterOptions } from "~/entity/hooks/use-deferred-reference-filter-options";
import { useEntityMetadata } from "~/entity/metadata";
import { ManifestFilterBar } from "~/entity/table/manifest-filter-bar";
import { useCopyLastWeek } from "~/features/meal/copy-meals";
import { CopyIcon } from "~/ui/icons/copy.gen";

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
    const period =
      calendarPeriodParam.parse(search.period) ?? DEFAULT_CALENDAR_PERIOD;
    const filterOptions = useDeferredReferenceFilterOptions(
      calendarSourceEntity(source),
    );
    const filters = useMemo(
      () => ({
        filters: {
          [source]: buildFiltersFromManifest(
            specs,
            filterGetterFromSearch(specs, search),
          ),
        },
      }),
      [search, specs],
    );
    const onSearchChange = useCallback(
      (patch: Record<string, string | undefined>) => navigate(patch, REPLACE),
      [navigate],
    );
    const copyLastWeek = useCopyLastWeek();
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
            filterOptions={filterOptions}
            onSearchChange={onSearchChange}
          />
        )}
        menuItems={
          kind === "meal" && period === "week"
            ? (range) => [
                {
                  key: "copy-last-week",
                  label: "Copy last week's meals",
                  icon: CopyIcon,
                  disabled: copyLastWeek.pending,
                  onSelect: () => copyLastWeek.copy(range.startDate),
                },
              ]
            : undefined
        }
        onPeriodChange={(next) =>
          navigate(
            { period: next === DEFAULT_CALENDAR_PERIOD ? undefined : next },
            REPLACE,
          )
        }
        onDateChange={(next) => navigate({ calendarDate: next }, REPLACE)}
      />
    );
  };
}
