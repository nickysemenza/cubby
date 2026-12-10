import { CALENDAR_SHARED_MEMBER } from "@cubby/schemas/calendar";
import { multiFilterSpec } from "@cubby/schemas/entity-definitions/list-filters";
import { UsersIcon } from "@phosphor-icons/react/dist/csr/Users";
import { useMemo } from "react";

import { MemberAvatar } from "~/entity/components/member-avatar";
import { useCachedHouseholdMembers } from "~/entity/components/member-full-name";
import {
  type FilterSpec,
  referenceFilterOptionsKey,
} from "~/entity/filter-manifest";
import { useDeferredEntityRosters } from "~/entity/hooks/use-deferred-reference-filter-options";
import { FilterPills } from "~/entity/table/filter-pills";
import { ManifestFilterBar } from "~/entity/table/manifest-filter-bar";

import {
  useCalendarFilterSpecs,
  calendarScheduleFilterSpecs,
} from "./calendar-filter-specs";
import { KIND_ICONS } from "./calendar-icons";
import {
  CALENDAR_KINDS_FILTER,
  CALENDAR_MEMBERS_FILTER,
} from "./calendar-search";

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
  const householdMembers = useCachedHouseholdMembers();
  const membersSpec = useMemo<FilterSpec | null>(
    () =>
      householdMembers.length > 0
        ? multiFilterSpec({
            columnId: CALENDAR_MEMBERS_FILTER,
            kind: "multiselect",
            label: "Members",
            placeholder: "Filter by member...",
            options: [
              ...householdMembers.map((member) => ({
                value: member.shortcode,
                label: member.label,
              })),
              { value: CALENDAR_SHARED_MEMBER, label: "Shared" },
            ],
          })
        : null,
    [householdMembers],
  );
  const memberByCode = useMemo(
    () => new Map(householdMembers.map((member) => [member.shortcode, member])),
    [householdMembers],
  );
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
      {membersSpec && (
        <FilterPills
          spec={membersSpec}
          search={search}
          onSearchChange={onSearchChange}
          label="Household members shown"
          renderPrefix={(value) => {
            const member = memberByCode.get(value);
            if (!member)
              return <UsersIcon className="size-3 shrink-0" aria-hidden />;
            return (
              <MemberAvatar
                ledgerPartyId={member.shortcode}
                name={member.fullName}
                size="pill"
              />
            );
          }}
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
