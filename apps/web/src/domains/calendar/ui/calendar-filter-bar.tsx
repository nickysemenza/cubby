import {
  CALENDAR_SHARED_MEMBER,
  calendarSourceEntity,
  type CalendarSourceKind,
} from "@cubby/schemas/calendar";
import { CALENDAR_KIND_SPECS } from "@cubby/schemas/calendar-kind-spec";
import { multiFilterSpec } from "@cubby/schemas/entity-definitions/list-filters";
import { useMemo } from "react";

import { MemberAvatar } from "~/entity/components/member-avatar";
import { useCachedHouseholdMembers } from "~/entity/components/member-full-name";
import { OrderScopePicker } from "~/entity/components/order-scope-picker";
import {
  type FilterSpec,
  referenceFilterOptionsKey,
} from "~/entity/filter-manifest";
import { useDeferredEntityRosters } from "~/entity/hooks/use-deferred-reference-filter-options";
import { FilterPills, filterPillsState } from "~/entity/table/filter-pills";
import { ManifestFilterBar } from "~/entity/table/manifest-filter-bar";
import { PeopleIcon } from "~/ui/icons/people.gen";

import { GOOGLE_EVENT_COLOR } from "./calendar-event-style";
import {
  useCalendarFilterSpecs,
  calendarScheduleFilterSpecs,
} from "./calendar-filter-specs";
import {
  CALENDAR_KINDS_FILTER,
  CALENDAR_MEMBERS_FILTER,
  calendarKinds,
} from "./calendar-search";

/** Each Show pill's dot is its kind's colour, so the row doubles as the legend. */
function KindDot({ kind }: { kind: string }) {
  const source = calendarKinds.find((known) => known === kind);
  if (!source) return null;
  const color =
    source === "event"
      ? GOOGLE_EVENT_COLOR
      : `var(--brand-${CALENDAR_KIND_SPECS[calendarSourceEntity(source)].colorToken})`;
  return (
    <span
      aria-hidden
      className="size-2 shrink-0 rounded-full"
      style={{ backgroundColor: color }}
    />
  );
}

/** How many records each shown kind holds in the period. */
export type CalendarKindCounts = Partial<Record<CalendarSourceKind, number>>;

interface CalendarFilterBarProps {
  search: Readonly<Record<string, string | undefined>>;
  onSearchChange: (params: Record<string, string | undefined>) => void;
  mode?: "calendar" | "schedule";
  /** True when a member filter is active (replaces the orders switch). */
  memberFilterActive?: boolean;
  /**
   * Counts for the kinds on screen. A hidden kind is never read (the server
   * leaves it out), so its pill carries no figure.
   */
  kindCounts?: CalendarKindCounts;
}

/** Supplies the calendar's runtime picklists to the shared manifest bar. */
export function CalendarFilterBar({
  search,
  onSearchChange,
  mode = "calendar",
  memberFilterActive,
  kindCounts,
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
            icon: "person" as const,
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
  const kindsSpec = visibleSpecs?.find(
    (spec) => spec.columnId === CALENDAR_KINDS_FILTER,
  );
  const fields = useMemo(() => {
    if (!kindsSpec || !visibleSpecs) return;
    const { visible } = filterPillsState(kindsSpec, search);
    return visibleSpecs
      .filter((spec) => spec !== kindsSpec)
      .map((spec) => {
        const [kind] = spec.columnId.split(".");
        if (!kind || visible.has(kind) || spec.unsupportedReason) return spec;
        return {
          ...spec,
          unsupportedReason:
            "Show " + (spec.group ?? "this category") + " to use this filter.",
        };
      });
  }, [visibleSpecs, kindsSpec, search]);
  if (!fields) return null;
  const hasMemberFilter =
    memberFilterActive ?? Boolean(search.members || search.membersExclude);
  const showOrderScope = mode !== "schedule" && !hasMemberFilter;
  const orderScope = search.orders === "everyone" ? "everyone" : "mine";
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-1">
      {kindsSpec && (
        <FilterPills
          reserveReset
          mouseHold
          spec={kindsSpec}
          search={search}
          onSearchChange={onSearchChange}
          renderPrefix={(value) => <KindDot kind={value} />}
          renderSuffix={(value) => {
            const source = calendarKinds.find((kind) => kind === value);
            const count = source ? kindCounts?.[source] : undefined;
            return (
              <span
                className={
                  !count
                    ? "min-w-[2ch] text-end font-mono font-normal text-muted-foreground tabular-nums"
                    : "min-w-[2ch] text-end font-mono font-normal tabular-nums"
                }
              >
                {count}
              </span>
            );
          }}
          className="gap-1 [&>button]:px-1"
          label="Calendar kinds shown"
        />
      )}
      {membersSpec && (
        <FilterPills
          reserveReset
          mouseHold
          spec={membersSpec}
          search={search}
          onSearchChange={onSearchChange}
          label="Household members shown"
          prefixOnly
          renderPrefix={(value) => {
            const member = memberByCode.get(value);
            if (!member)
              return <PeopleIcon className="size-3 shrink-0" aria-hidden />;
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
      {showOrderScope && (
        <OrderScopePicker
          value={orderScope}
          onValueChange={(next) =>
            onSearchChange({ orders: next === "mine" ? undefined : next })
          }
        />
      )}
      <ManifestFilterBar
        className="md:[&_button]:h-6 md:[&_button]:min-h-0"
        specs={fields}
        filterOptions={filterOptions}
        search={search}
        onSearchChange={onSearchChange}
      />
    </div>
  );
}
