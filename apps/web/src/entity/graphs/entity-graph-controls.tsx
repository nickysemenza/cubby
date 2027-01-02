import { parseShortcode } from "@cubby/schemas/values/shortcode";
import { useId, useMemo } from "react";

import { EntityIcon } from "~/entity/entities";
import type {
  GraphData,
  GraphFilters,
} from "~/ui/data-ink/dependency-graph-model";
import type { ComboboxItem } from "~/ui/forms/combobox-types";
import { Picker } from "~/ui/forms/picker";
import type { PickerOption } from "~/ui/forms/picker-option";
import { Checkbox } from "~/ui/primitives/checkbox";
import { Input } from "~/ui/primitives/input";
import { Row } from "~/ui/surfaces/row";
import { Stack } from "~/ui/surfaces/stack";

/** Above this many locations a typed filter beats scanning the list. */
const CHOOSE_MODE_MAX = 12;

const WORK_KIND_OPTIONS: PickerOption[] = [
  { value: "all", label: "Projects & tasks" },
  { value: "project", label: "Projects only" },
  { value: "task", label: "Tasks only" },
];

const GROUP_BY_OPTIONS: PickerOption[] = [
  { value: "hierarchy", label: "Hierarchy" },
  { value: "location", label: "Location" },
  { value: "both", label: "Location & hierarchy" },
  { value: "none", label: "None" },
];

const RECIPE_DIRECTION_OPTIONS: PickerOption[] = [
  { value: "all", label: "Both directions" },
  { value: "upstream", label: "Recipes using this" },
  { value: "downstream", label: "Used recipes" },
];

const WORK_DIRECTION_OPTIONS: PickerOption[] = [
  { value: "all", label: "Both directions" },
  { value: "upstream", label: "Blockers" },
  { value: "downstream", label: "Blocked work" },
];

export function EntityGraphControls({
  data,
  filters,
  onChange,
  recipes,
  search,
  onSearch,
}: {
  data: GraphData;
  filters: GraphFilters;
  onChange: (patch: Partial<GraphFilters>) => void;
  recipes: boolean;
  search: string;
  onSearch: (value: string) => void;
}) {
  const id = useId();
  const locationOptions = useMemo(
    (): PickerOption[] => [
      { value: "all", label: "All locations" },
      { value: "location:", label: "No location" },
      ...[...new Set(data.nodes.flatMap((node) => node.locations ?? []))]
        .sort()
        .map((location) => ({
          value: `location:${location}`,
          label: location,
        })),
    ],
    [data.nodes],
  );
  const focusItems = useMemo(
    (): ComboboxItem[] =>
      data.nodes
        .filter(
          (node) =>
            !filters.workKind ||
            filters.workKind === "all" ||
            node.kind === filters.workKind,
        )
        .filter(
          (node) =>
            filters.location === undefined ||
            (filters.location === ""
              ? !node.locations?.length
              : node.locations?.includes(filters.location)),
        )
        .filter(
          (node) =>
            node.id === filters.focus ||
            `${node.name} ${node.id}`
              .toLowerCase()
              .includes(search.toLowerCase()),
        )
        .map((node) => {
          // Graph nodes span entities, so each row's glyph follows its code.
          const entity = parseShortcode(node.id)?.type;
          return {
            id: node.id,
            shortcode: node.id,
            name: node.name,
            ...(node.kindLabel && { detail: node.kindLabel }),
            thumb: {
              imageUrl: node.imageUrl ?? null,
              fallback: entity ? (
                <EntityIcon entity={entity} size={14} />
              ) : null,
            },
          };
        }),
    [data.nodes, filters.workKind, filters.location, filters.focus, search],
  );
  // One compact row of fixed-width controls; it wraps only on narrow screens,
  // and the toggles sit on their own line below.
  return (
    <Stack gap="sm">
      <Row
        wrap
        align="center"
        gap="sm"
        aria-label="Graph filters"
        className="text-sm"
      >
        {!recipes && (
          <Picker
            mode="choose"
            compact
            label="Record types"
            className="w-40 max-w-full min-w-0"
            options={WORK_KIND_OPTIONS}
            value={filters.workKind ?? "all"}
            onValueChange={(value) => {
              if (value === "all" || value === "project" || value === "task")
                onChange({ workKind: value, focus: undefined });
            }}
          />
        )}
        {!recipes && (
          <Row align="center" gap="xs" className="max-w-full min-w-0">
            <label htmlFor={`${id}-location`} className="text-muted-foreground">
              Location
            </label>
            <Picker
              mode={
                locationOptions.length > CHOOSE_MODE_MAX ? "search" : "choose"
              }
              inputId={`${id}-location`}
              compact
              label="Location"
              className="w-44 max-w-full min-w-0"
              options={locationOptions}
              value={
                filters.location === undefined
                  ? "all"
                  : `location:${filters.location}`
              }
              onValueChange={(value) => {
                if (value === null) return;
                onChange({
                  location:
                    value === "all"
                      ? undefined
                      : value.slice("location:".length),
                  focus: undefined,
                });
              }}
            />
          </Row>
        )}
        {!recipes && (
          <Row align="center" gap="xs" className="max-w-full min-w-0">
            <label htmlFor={`${id}-group-by`} className="text-muted-foreground">
              Group by
            </label>
            <Picker
              mode="choose"
              inputId={`${id}-group-by`}
              compact
              label="Group by"
              className="w-44 max-w-full min-w-0"
              options={GROUP_BY_OPTIONS}
              value={
                filters.groupByLocation
                  ? filters.grouped
                    ? "both"
                    : "location"
                  : filters.grouped
                    ? "hierarchy"
                    : "none"
              }
              onValueChange={(value) =>
                onChange({
                  grouped: value === "hierarchy" || value === "both",
                  groupByLocation: value === "location" || value === "both",
                })
              }
            />
          </Row>
        )}
        <Picker
          mode="choose"
          compact
          label="Dependency direction"
          className="w-44 max-w-full min-w-0"
          options={recipes ? RECIPE_DIRECTION_OPTIONS : WORK_DIRECTION_OPTIONS}
          value={filters.direction}
          onValueChange={(value) => {
            if (
              value === "all" ||
              value === "upstream" ||
              value === "downstream"
            )
              onChange({ direction: value });
          }}
        />
        <Input
          aria-label="Find graph record"
          placeholder="Find by name or code…"
          value={search}
          onChange={(event) => onSearch(event.target.value)}
          className="w-56 max-w-full min-w-0"
        />
        <Picker
          compact
          label="Focus record"
          className="w-56 max-w-full min-w-0"
          placeholder="All records"
          clearable
          items={focusItems}
          value={focusItems.find((item) => item.id === filters.focus) ?? null}
          setValue={(item) => onChange({ focus: item?.id })}
        />
      </Row>
      <Row wrap gap="md">
        {(
          [
            { key: "grouped", label: "Group by cookbook" },
            { key: "reduceEdges", label: "Hide redundant dependency edges" },
            recipes
              ? {
                  key: "hideUnconnected" as const,
                  label: "Hide unconnected recipes",
                }
              : { key: "hideCompleted" as const, label: "Hide completed work" },
          ] as const
        )
          .filter(({ key }) => recipes || key !== "grouped")
          .map(({ key, label }) => (
            <Row key={key} align="center" gap="sm">
              <Checkbox
                id={`${id}-${key}`}
                checked={filters[key]}
                onCheckedChange={(checked) => onChange({ [key]: checked })}
              />
              <label htmlFor={`${id}-${key}`} className="text-sm">
                {label}
              </label>
            </Row>
          ))}
      </Row>
    </Stack>
  );
}
