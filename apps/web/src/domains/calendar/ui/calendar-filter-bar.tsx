import {
  CALENDAR_SHARED_MEMBER,
  calendarSourceEntity,
  type CalendarSourceKind,
} from "@cubby/schemas/calendar";
import { CALENDAR_KIND_SPECS } from "@cubby/schemas/calendar-kind-spec";
import {
  filterUrlKey,
  multiFilterSpec,
} from "@cubby/schemas/entity-definitions/list-filters";
import {
  includeExcludeValues,
  splitFilterList,
} from "@cubby/schemas/filter-sentinel-fields";
import { useCallback, useMemo } from "react";

import { MemberAvatar } from "~/entity/components/member-avatar";
import { useCachedHouseholdMembers } from "~/entity/components/member-full-name";
import { OrderScopePicker } from "~/entity/components/order-scope-picker";
import {
  type FilterSpec,
  referenceFilterOptionsKey,
} from "~/entity/filter-manifest";
import { useDeferredEntityRosters } from "~/entity/hooks/use-deferred-reference-filter-options";
import { ManifestFilterBar } from "~/entity/table/manifest-filter-bar";
import type { FilterBarField } from "~/ui/data-ink/table/filter-bar-core";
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

/** The visible option values of a multiselect toggle spec in URL state. */
function visibleToggleValues(
  spec: FilterSpec,
  search: Readonly<Record<string, string | undefined>>,
): ReadonlySet<string> {
  const all = (spec.options ?? []).map((option) => option.value);
  const includeKey = filterUrlKey(spec);
  const excludeKey = spec.exclude?.field;
  const known = (key: string | undefined) => {
    if (!key) return undefined;
    const values = splitFilterList(search[key]).filter((value) =>
      all.includes(value),
    );
    return values.length > 0 ? values : undefined;
  };
  return new Set(
    includeExcludeValues(all, known(includeKey), known(excludeKey)),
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
            placeholder: "Filter by member…",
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
  const memberByCode = useMemo(() => {
    const byCode = new Map<string, (typeof householdMembers)[number]>();
    for (const member of householdMembers) byCode.set(member.shortcode, member);
    return byCode;
  }, [householdMembers]);
  const references = useMemo(() => {
    const out: {
      key: string;
      target: NonNullable<FilterSpec["referenceEntity"]>;
    }[] = [];
    for (const spec of specs ?? []) {
      const key = referenceFilterOptionsKey(spec);
      if (key && spec.referenceEntity) {
        out.push({ key, target: spec.referenceEntity });
      }
    }
    return out;
  }, [specs]);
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
    const visible = visibleToggleValues(kindsSpec, search);
    const categorySpecs = visibleSpecs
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
    return [kindsSpec, ...(membersSpec ? [membersSpec] : []), ...categorySpecs];
  }, [visibleSpecs, kindsSpec, membersSpec, search]);
  const decorateField = useCallback(
    (field: FilterBarField): FilterBarField => {
      if (field.key === CALENDAR_KINDS_FILTER) {
        return {
          ...field,
          shelf: "toggles",
          shelfLabel: "Calendar kinds shown",
          solo: { enabled: true, reserveReset: false, mouseHold: true },
          renderOptionPrefix: (option) => <KindDot kind={option.value} />,
          renderOptionSuffix: (option) => {
            const source = calendarKinds.find((kind) => kind === option.value);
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
          },
        };
      }
      if (field.key === CALENDAR_MEMBERS_FILTER) {
        return {
          ...field,
          shelf: "toggles",
          shelfLabel: "Household members shown",
          solo: {
            enabled: true,
            reserveReset: false,
            mouseHold: true,
            prefixOnly: true,
          },
          renderOptionPrefix: (option) => {
            const member = memberByCode.get(option.value);
            if (!member)
              return <PeopleIcon className="size-3 shrink-0" aria-hidden />;
            return (
              <MemberAvatar
                ledgerPartyId={member.shortcode}
                name={member.fullName}
                size="pill"
              />
            );
          },
        };
      }
      return field;
    },
    [kindCounts, memberByCode],
  );
  if (!fields) return null;
  const hasMemberFilter =
    memberFilterActive ?? Boolean(search.members || search.membersExclude);
  const showOrderScope = mode !== "schedule" && !hasMemberFilter;
  const orderScope = search.orders === "everyone" ? "everyone" : "mine";
  return (
    <ManifestFilterBar
      specs={fields}
      filterOptions={filterOptions}
      search={search}
      onSearchChange={onSearchChange}
      decorateField={decorateField}
      trailingSlot={
        showOrderScope ? (
          <OrderScopePicker
            value={orderScope}
            onValueChange={(next) =>
              onSearchChange({ orders: next === "mine" ? undefined : next })
            }
          />
        ) : undefined
      }
    />
  );
}
