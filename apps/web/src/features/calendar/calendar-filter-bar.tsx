import type { CalendarSourceKind } from "@cubby/schemas/calendar";
import { cn } from "cn";
import { useMemo } from "react";

import { referenceFilterOptionsKey } from "~/entity/filter-manifest";
import { useDeferredEntityRosters } from "~/entity/hooks/use-deferred-reference-filter-options";
import { ManifestFilterBar } from "~/entity/table/manifest-filter-bar";

import {
  useCalendarFilterSpecs,
  calendarScheduleFilterSpecs,
} from "./calendar-filter-specs";
import { KIND_ICONS } from "./calendar-icons";
import { calendarKinds } from "./calendar-search";

const KIND_PILLS: readonly {
  kind: CalendarSourceKind;
  label: string;
  icon: (typeof KIND_ICONS)[keyof typeof KIND_ICONS];
}[] = [
  { kind: "task", label: "Tasks", icon: KIND_ICONS.task },
  { kind: "meal", label: "Meals", icon: KIND_ICONS.meal },
  { kind: "spending", label: "Spending", icon: KIND_ICONS.purchase },
  { kind: "shipment", label: "Shipments", icon: KIND_ICONS.shipment },
  { kind: "project", label: "Projects", icon: KIND_ICONS.project },
  { kind: "planting", label: "Plantings", icon: KIND_ICONS.planting },
];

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
  const activeKinds = useMemo(
    () =>
      new Set(
        (search.kinds ?? "")
          .split(",")
          .filter((value): value is CalendarSourceKind =>
            calendarKinds.some((kind) => kind === value),
          ),
      ),
    [search.kinds],
  );
  const toggleKind = (kind: CalendarSourceKind) => {
    const next = new Set(activeKinds);
    if (next.has(kind)) next.delete(kind);
    else next.add(kind);
    onSearchChange({
      kinds:
        next.size === 0 || next.size === calendarKinds.length
          ? undefined
          : [...next].join(","),
    });
  };
  if (!visibleSpecs) return null;

  return (
    <div className="flex flex-wrap items-center gap-1.5">
      {mode === "calendar" && (
        <fieldset
          aria-label="Filter by calendar kind"
          className="m-0 flex flex-wrap items-center gap-1 border-0 p-0"
        >
          {KIND_PILLS.map(({ kind, label, icon: Icon }) => {
            const active = activeKinds.has(kind);
            return (
              <button
                key={kind}
                type="button"
                aria-pressed={active}
                onClick={() => toggleKind(kind)}
                className={cn(
                  "inline-flex h-6 items-center gap-1 rounded-sm border px-2 text-xs font-medium transition-colors outline-none focus-visible:ring-2 focus-visible:ring-primary",
                  active
                    ? "border-primary/50 bg-primary/10 text-foreground"
                    : "border-border bg-sheet text-muted-foreground hover:bg-well hover:text-foreground",
                )}
              >
                <Icon className="size-3 shrink-0" aria-hidden />
                <span>{label}</span>
              </button>
            );
          })}
        </fieldset>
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
