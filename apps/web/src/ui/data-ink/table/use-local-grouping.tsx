import type { ListGroupSummary } from "@cubby/schemas/pagination";
import type { CrossPlatformIconName } from "@cubby/schemas/values/icons";
import type { RowData } from "@tanstack/react-table";
import { useCallback, useMemo, useState } from "react";

import { AttributeIcon } from "~/ui/domain/attribute-icon";
import { CheckIcon } from "~/ui/icons/check.gen";
import { ChevronDownIcon } from "~/ui/icons/chevron-down.gen";
import { RowsIcon } from "~/ui/icons/rows.gen";
import { Button } from "~/ui/primitives/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "~/ui/primitives/dropdown-menu";

import type { CubbyTable } from "./table-features";
import type { GroupConfig } from "./use-grouped-list";

export interface LocalGroupOption<T> {
  /** Stable key for this grouping dimension (e.g. "cadence", "entity"). */
  key: string;
  /** Label shown in the Group by menu and GroupConfig choice. */
  label: string;
  /** Optional cross-platform attribute icon for this grouping option. */
  icon?: CrossPlatformIconName;
  /** Group bucket value for a row; rows sharing a value land in one section. */
  value: (row: T) => string;
  /** Human label for a group bucket (defaults to the bucket value). */
  groupLabel?: (value: string, row: T) => string;
  /** Explicit group ordering; unlisted values sort alphabetically after listed ones. */
  order?: readonly string[];
  /** Label used when a row has no value. */
  noValueLabel?: string;
  /** Optional custom header decoration (aside/actions/labelContent) per group. */
  header?: (
    group: ListGroupSummary,
    rows: readonly T[],
  ) => ReturnType<NonNullable<GroupConfig["header"]>>;
}

export interface LocalGroupingResult {
  /** Pass straight to `<RTable groupConfig={grouping.groupConfig} />`. */
  groupConfig: GroupConfig | undefined;
  /** Current grouping key, or `"none"` when ungrouped. */
  groupBy: string;
  /** Switches the active grouping dimension (or `"none"`). */
  setGroupBy: (next: string) => void;
  /** Ready-to-render `Group by` menu control for `RTable`'s `additionalToolbarContent`. */
  control: React.ReactNode;
}

/**
 * Shared client-side grouping for bounded `useLocalTable` + `RTable` tables.
 * Builds `GroupConfig` from the table's filtered/sorted row model (preserving
 * active column sorting within each section), manages section collapse/expand,
 * and provides a consistent `Group by` dropdown matching `ListGroupMenu`.
 */
export function useLocalGrouping<T extends RowData>({
  table,
  getRowId,
  options,
  defaultGroupBy,
}: {
  table: CubbyTable<T>;
  getRowId: (row: T) => string;
  options: readonly LocalGroupOption<T>[];
  defaultGroupBy?: string;
}): LocalGroupingResult {
  const initialKey = defaultGroupBy ?? options[0]?.key ?? "none";
  const [groupBy, setGroupByState] = useState<string>(initialKey);
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(
    () => new Set(),
  );

  const setGroupBy = useCallback((next: string) => {
    setGroupByState(next);
    setCollapsed(new Set());
  }, []);

  const onToggle = useCallback((key: string) => {
    setCollapsed((previous) => {
      const next = new Set(previous);
      if (!next.delete(key)) next.add(key);
      return next;
    });
  }, []);

  const activeOption = useMemo(
    () => options.find((option) => option.key === groupBy),
    [options, groupBy],
  );

  const tableRows = table.getRowModel().rows;

  const groupConfig = useMemo<GroupConfig | undefined>(() => {
    if (!activeOption || tableRows.length === 0) return undefined;

    const buckets = new Map<
      string,
      { value: string; label: string; rows: T[] }
    >();
    const memberships = tableRows.map(({ original: row }) => {
      const raw = activeOption.value(row);
      const bucket = buckets.get(raw);
      if (bucket) {
        bucket.rows.push(row);
      } else {
        buckets.set(raw, {
          value: raw,
          label: activeOption.groupLabel
            ? activeOption.groupLabel(raw, row)
            : raw,
          rows: [row],
        });
      }
      return { id: getRowId(row), path: [raw] };
    });

    const rank = activeOption.order
      ? new Map(activeOption.order.map((value, index) => [value, index]))
      : undefined;

    const orderedBuckets = [...buckets.values()].toSorted((a, b) => {
      if (rank) {
        const ra = rank.get(a.value) ?? Number.MAX_SAFE_INTEGER;
        const rb = rank.get(b.value) ?? Number.MAX_SAFE_INTEGER;
        if (ra !== rb) return ra - rb;
      }
      return a.label.localeCompare(b.label);
    });

    const groups: ListGroupSummary[] = orderedBuckets.map((bucket) => ({
      key: JSON.stringify([bucket.value]),
      path: [bucket.value],
      label: bucket.label,
      count: bucket.rows.length,
      parentCount: tableRows.length,
      fraction: null,
      overlapping: false,
    }));

    const optionHeader = activeOption.header;
    return {
      choice: {
        key: activeOption.key,
        listed: true,
        multiple: false,
        dateKind: null,
        buckets: [],
        label: activeOption.label,
        icon: activeOption.icon ?? "choice",
        section: "core",
        noValueLabel: activeOption.noValueLabel ?? "Other",
        reason: null,
        value: { kind: "derived", options: null },
        filter: null,
        levels: 0,
        levelReason: `${activeOption.label} is a flat local group.`,
      },
      groups,
      memberships,
      collapsed,
      onToggle,
      header: optionHeader
        ? (group) =>
            optionHeader(group, buckets.get(group.path[0] ?? "")?.rows ?? [])
        : undefined,
    };
  }, [activeOption, tableRows, getRowId, collapsed, onToggle]);

  const control = useMemo(
    () => (
      <LocalGroupByControl
        options={options}
        value={groupBy}
        onChange={setGroupBy}
      />
    ),
    [options, groupBy, setGroupBy],
  );

  return { groupConfig, groupBy, setGroupBy, control };
}

function LocalGroupByControl<T>({
  options,
  value,
  onChange,
}: {
  options: readonly LocalGroupOption<T>[];
  value: string;
  onChange: (next: string) => void;
}) {
  const active = options.find((option) => option.key === value);
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="h-(--input-height) shrink-0 gap-1.5 text-sm"
            aria-label={active ? `Group by: ${active.label}` : "Group by: None"}
          />
        }
      >
        <RowsIcon aria-hidden="true" className="size-3.5" />
        {active ? `Group: ${active.label}` : "Group by"}
        <ChevronDownIcon aria-hidden="true" className="size-3.5" />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="min-w-44">
        {options.map((option) => (
          <DropdownMenuItem
            key={option.key}
            aria-current={option.key === value ? "true" : undefined}
            onClick={() => onChange(option.key)}
          >
            <AttributeIcon name={option.icon ?? "choice"} />
            <span>{option.label}</span>
            {option.key === value ? (
              <CheckIcon
                aria-hidden="true"
                className="ml-auto size-3.5 shrink-0"
              />
            ) : null}
          </DropdownMenuItem>
        ))}
        <DropdownMenuSeparator />
        <DropdownMenuItem
          aria-current={value === "none" ? "true" : undefined}
          onClick={() => onChange("none")}
        >
          <span>None</span>
          {value === "none" ? (
            <CheckIcon
              aria-hidden="true"
              className="ml-auto size-3.5 shrink-0"
            />
          ) : null}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
