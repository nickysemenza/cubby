import {
  projectStatusSchema,
  projectStatusValues,
} from "@cubby/schemas/project";
import { PROJECT_STATUS_LABELS } from "@cubby/schemas/project-fields";
import { capitalize } from "@cubby/shared";
import { FunnelIcon } from "@phosphor-icons/react/dist/csr/Funnel";
import { type ReactNode, useId, useMemo, useState } from "react";

import { Picker } from "~/ui/combobox/picker";
import type { PickerOption } from "~/ui/combobox/picker-option";
import { Row } from "~/ui/layout/row";
import { Stack } from "~/ui/layout/stack";
import { Overlay } from "~/ui/overlays/overlay";
import { Button } from "~/ui/primitives/button";

import {
  activeFilterCount,
  DATE_RANGE_PRESETS,
  type Filters,
  hasActiveFilters,
} from "./dashboard-filter-state";

const DATE_PRESET_LABELS = new Map<string, string>(
  DATE_RANGE_PRESETS.map(({ key, label }) => [key, label]),
);

type DashboardFiltersProps = {
  filters: Filters;
  onFiltersChange: (filters: Filters) => void;
  availableKinds: string[];
  availableLocations: string[];
  /** Distinct years present in expense/task dates, newest first. */
  availableYears: string[];
  availableCompletionYears: string[];
  savedViews: ReactNode;
};

/**
 * The project scope stays in the URL, but its detailed controls no longer
 * compete with the dashboard's first decision. The compact trigger shows the
 * active count; the responsive dialog carries saved views and all fields.
 */
export function DashboardFilters(props: DashboardFiltersProps) {
  const [open, setOpen] = useState(false);
  const count = activeFilterCount(props.filters);

  return (
    <>
      <Button
        type="button"
        variant="outline"
        size="sm"
        onClick={() => setOpen(true)}
        aria-label={count > 0 ? `Filters, ${count} active` : "Filter projects"}
      >
        <FunnelIcon />
        {count > 0 ? `Filters (${count})` : "Filter"}
      </Button>

      <Overlay
        open={open}
        onOpenChange={setOpen}
        title="Project filters"
        description="Narrow projects, work, and spend together."
        size="lg"
        cancelLabel="Done"
      >
        <DashboardFilterControls {...props} />
      </Overlay>
    </>
  );
}

function DashboardFilterControls({
  filters,
  onFiltersChange,
  availableKinds,
  availableLocations,
  availableYears,
  availableCompletionYears,
  savedViews,
}: DashboardFiltersProps) {
  const yearId = useId();
  const completionYearId = useId();
  const yearOptions = useMemo<PickerOption[]>(
    () => [
      { value: "", label: "Any year" },
      ...availableYears.map((year) => ({ value: year, label: year })),
    ],
    [availableYears],
  );
  const completionYearOptions = useMemo<PickerOption[]>(
    () => [
      { value: "", label: "Any completion year" },
      ...availableCompletionYears.map((year) => ({ value: year, label: year })),
    ],
    [availableCompletionYears],
  );

  const setValues = (
    key: "statuses" | "kinds" | "locations",
    values: readonly string[],
  ) => onFiltersChange({ ...filters, [key]: new Set(values) });

  const selectedYear = /^\d{4}$/.test(filters.dateRange ?? "")
    ? (filters.dateRange ?? "")
    : "";
  return (
    <Stack gap="lg">
      {savedViews}

      <Stack gap="md">
        <MultiFilterField
          label="Status"
          options={projectStatusValues.map((value) => {
            const status = projectStatusSchema.safeParse(value);
            return {
              value,
              label: status.success
                ? PROJECT_STATUS_LABELS[status.data]
                : value,
            };
          })}
          values={filters.statuses}
          onValuesChange={(values) => setValues("statuses", values)}
        />
        <MultiFilterField
          label="Kind"
          options={availableKinds.map((value) => ({
            value,
            label: capitalize(value),
          }))}
          values={filters.kinds}
          onValuesChange={(values) => setValues("kinds", values)}
        />
        <MultiFilterField
          label="Location"
          options={availableLocations.map((value) => ({ value, label: value }))}
          values={filters.locations}
          onValuesChange={(values) => setValues("locations", values)}
        />
        {/* Single-select: a union of date ranges isn't meaningful. Narrows
            expenses (by date), tasks (by due date), and the project set (by
            interval overlap) — undated projects drop out of that last one
            while a window is set. */}
        <Stack gap="xs">
          <span className="text-xs font-medium text-muted-foreground">
            Date range
          </span>
          <Picker
            mode="segmented"
            label="Date range"
            options={[
              { value: "", label: "Any" },
              ...DATE_RANGE_PRESETS.map(({ key }) => ({
                value: key,
                label: DATE_PRESET_LABELS.get(key) ?? key,
              })),
            ]}
            // A calendar year, set below, leaves every preset off.
            value={
              DATE_PRESET_LABELS.has(filters.dateRange ?? "")
                ? (filters.dateRange ?? "")
                : filters.dateRange
                  ? null
                  : ""
            }
            onValueChange={(value) =>
              onFiltersChange({ ...filters, dateRange: value || null })
            }
          />
          <span className="text-xs text-muted-foreground">
            Narrows expenses, tasks and projects by date.
          </span>
        </Stack>
        <Stack gap="xs">
          <label
            htmlFor={yearId}
            className="text-xs font-medium text-muted-foreground"
          >
            Calendar year
          </label>
          <Picker
            mode="choose"
            inputId={yearId}
            label="Calendar year"
            options={yearOptions}
            value={selectedYear}
            onValueChange={(value) =>
              onFiltersChange({
                ...filters,
                dateRange: value || null,
              })
            }
          />
        </Stack>
        <Stack gap="xs">
          <label
            htmlFor={completionYearId}
            className="text-xs font-medium text-muted-foreground"
          >
            Completed
          </label>
          <Picker
            mode="choose"
            inputId={completionYearId}
            label="Completed"
            options={completionYearOptions}
            value={filters.completionYear ?? ""}
            onValueChange={(value) =>
              onFiltersChange({
                ...filters,
                completionYear: value || null,
              })
            }
          />
        </Stack>
      </Stack>
    </Stack>
  );
}

/** The active URL scope belongs in the working surface, not hidden inside the
 * dialog that changes it. Absent for bare `/projects`. */
export function ActiveScopeSummary({
  filters,
  onClear,
}: {
  filters: Filters;
  onClear: () => void;
}) {
  const scopeSummary = activeScopeSummary(filters);
  if (scopeSummary.length === 0) return null;

  return (
    <Row align="center" justify="between" gap="sm" wrap>
      <p className="text-xs text-muted-foreground">
        {scopeSummary.join(" · ")}
      </p>
      <Button type="button" variant="ghost" size="sm" onClick={onClear}>
        Clear
      </Button>
    </Row>
  );
}

function activeScopeSummary(filters: Filters): string[] {
  if (!hasActiveFilters(filters)) return [];

  return [
    ...[...filters.statuses].map(
      (status) => PROJECT_STATUS_LABELS[status] ?? status,
    ),
    ...[...filters.kinds].map(capitalize),
    ...filters.locations,
    ...(filters.dateRange
      ? [DATE_PRESET_LABELS.get(filters.dateRange) ?? filters.dateRange]
      : []),
    ...(filters.completionYear ? [`Completed ${filters.completionYear}`] : []),
  ];
}

/** A labelled multi-value filter; none chosen means every value. */
function MultiFilterField({
  label,
  options,
  values,
  onValuesChange,
}: {
  label: string;
  options: readonly PickerOption[];
  values: ReadonlySet<string>;
  onValuesChange: (values: string[]) => void;
}) {
  const id = useId();
  if (options.length === 0) return null;
  return (
    <Stack gap="xs">
      <label htmlFor={id} className="text-xs font-medium text-muted-foreground">
        {label}
      </label>
      <Picker
        mode="choose"
        multiple
        inputId={id}
        label={label}
        placeholder={`Any ${label.toLowerCase()}`}
        options={options}
        values={[...values]}
        onValuesChange={onValuesChange}
      />
    </Stack>
  );
}
