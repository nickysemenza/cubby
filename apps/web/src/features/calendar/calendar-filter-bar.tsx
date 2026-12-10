import { useMemo } from "react";

import { referenceFilterOptionsKey } from "~/entity/filter-manifest";
import { useDeferredEntityRosters } from "~/entity/hooks/use-deferred-reference-filter-options";
import { FilterPills } from "~/entity/table/filter-pills";
import { ManifestFilterBar } from "~/entity/table/manifest-filter-bar";

import {
  useCalendarFilterSpecs,
  calendarScheduleFilterSpecs,
} from "./calendar-filter-specs";
import { KIND_ICONS } from "./calendar-icons";
import { CALENDAR_KINDS_FILTER } from "./calendar-search";

/** Pill glyphs by Show option; Spending reads as money, like its items. */
const KIND_PILL_ICONS = {
  ...KIND_ICONS,
  spending: KIND_ICONS.purchase,
};

interface CalendarFilterBarProps {
  search: Readonly<Record<string, string | undefined>>;
  onSearchChange: (params: Record<string, string | undefined>) => void;
  mode?: "calendar" | "schedule";
}

/** Supplies the calendar's runtime picklists to the shared manifest bar. */
export function CalendarFilterBar({
  search,
  onSearchChange,
  mode = "calendar",
}: CalendarFilterBarProps) {
  const specs = useCalendarFilterSpecs();
  const references = useMemo(
    () =>
      (specs ?? []).flatMap((spec) => {
        const key = referenceFilterOptionsKey(spec);
        return key && spec.referenceEntity
          ? [{ key, target: spec.referenceEntity }]
          : [];
      }),
    [specs],
  );
  const filterOptions = useDeferredEntityRosters(references);
  const visibleSpecs = useMemo(
    () =>
      mode === "schedule" && specs ? calendarScheduleFilterSpecs(specs) : specs,
    [mode, specs],
  );
  if (!visibleSpecs) return null;
  const kindsSpec = visibleSpecs.find(
    (spec) => spec.columnId === CALENDAR_KINDS_FILTER,
  );

  return (
    <div className="flex flex-wrap items-center gap-1.5">
      {mode === "calendar" && kindsSpec && (
        <FilterPills
          spec={kindsSpec}
          search={search}
          onSearchChange={onSearchChange}
          icons={KIND_PILL_ICONS}
          label="Calendar kinds shown"
        />
      )}
      <ManifestFilterBar
        className="md:[&_button]:h-6 md:[&_button]:min-h-0"
        specs={visibleSpecs}
        filterOptions={filterOptions}
        search={search}
        onSearchChange={onSearchChange}
      />
    </div>
  );
}
