import type { Entity, EntityRef } from "@cubby/schemas/entity";
import type {
  EntityFieldProvenance,
  MoneySummaryKind,
} from "@cubby/schemas/entity-fields";
import type { GeneratedListFieldPresentation } from "@cubby/schemas/entity-projection-types";
import { type NumberRange } from "@cubby/schemas/values/filter";
import type { CrossPlatformIconName } from "@cubby/schemas/values/icons";
import type {
  CellData,
  ColumnVisibilityState,
  RowData,
} from "@tanstack/react-table";
import { type ReactNode, useEffect } from "react";

import type { PickerRecordSource } from "~/ui/forms/combobox-types";
import type { PickerOption } from "~/ui/forms/picker-option-types";

import type { ColumnKind } from "./column-kind-widths";
import type { CubbyDefaultTableLayout } from "./column-layout";
import type { FilterBarField, FilterValueType } from "./filter-bar-core";
import type { CubbyColumn, CubbyTable } from "./table-features";

/** Editor capabilities shared by column `FilterConfig` and bar `FilterBarField`. */
export interface FilterEditorCapabilities {
  presentation?: GeneratedListFieldPresentation;
  /** The filter's declared name; it wins over the hosting column's header. */
  label?: string;
  /** The declared filter kind (`multiselect`, `idMulti`, `range`, …). */
  kind?: string;
  /** What the values are; drives the panel's type glyph and editor. */
  valueType?: FilterValueType;
  /** The entity an `entity` filter's values are records of. */
  referenceEntity?: string;
  /** The Filters panel section (the field's edit section, else by type). */
  group?: string;
  /** The type glyph override (an entity filter's entity icon). */
  icon?: ReactNode;
  /** A multiselect with no roster: its values are typed, comma-separated. */
  freeText?: boolean;
  /** Filters sharing a group hold one value between them: picking replaces. */
  exclusiveGroup?: string;
  options?: PickerOption[];
  /** A multi-valued field: the editor offers Match any | Match all. */
  matchAll?: boolean;
  /** A hierarchical reference: the editor shows its "Include sub-…" toggle. */
  subtree?: { label: string; default?: boolean };
  /** A value filter with an Exclude key: the editor offers is | is not. */
  exclude?: boolean;
  /** A date range: beside its presets the editor sets `from..to` bounds. */
  dateRange?: boolean;
  /** A number range: beside its presets the editor sets `min..max` bounds. */
  numberRange?: NumberRange;
  /** Deferred/server-backed option roster activation and search controls. */
  onActivate?: (selectedIds?: readonly string[]) => void;
  onSearchChange?: (query: string) => void;
  isLoading?: boolean;
  hasNextPage?: boolean;
  isFetchingNextPage?: boolean;
  onLoadMore?: () => void;
  error?: string | null;
  onRetry?: () => void;
  /** A roster of one entity's records: its pickers run in record mode. */
  records?: PickerRecordSource;
}

/** Configuration for an inline column-header filter. */
export interface FilterConfig extends FilterEditorCapabilities {
  placeholder: string;
  filterType?: "text" | "select" | "multiselect";
  /** Client-side facet hints are opt-in because most Cubby tables are server-backed. */
  facetCount?: boolean;
}

/** Structural meaning shared by manifest-built and specialist columns. */
export type EntityColumnRole =
  | "selection"
  | "image"
  | "gallery"
  | "identity"
  | "fact"
  | "action";

export type ColumnExplanation = {
  entity: EntityRef["entityKind"];
  field: string;
  label: string;
  path?: string;
};

export type RowColumnExplanation<TData> = {
  resolve: (row: TData) => ColumnExplanation | undefined;
};

/** Per-column Cubby rendering and editing conventions, bound through v9's meta slot. */
export interface CubbyColumnMeta<TData = CellData> {
  /** Stable table role; layout and styling must not infer this from an id. */
  entityColumnRole?: EntityColumnRole;
  /** A sentence column: fits its text beyond the short-text cap. */
  prose?: boolean;
  /** An actions column's menu items, shared with the desktop right-click menu. */
  rowMenu?: (row: TData) => ReactNode;
  /** The declaration's thematic band; columns in a band move and pin together. */
  columnGroup?: string;
  /** Starts pinned at the right edge, before the row's actions; can be unpinned. */
  pinnedEnd?: boolean;
  /** Generated origin metadata for relation-backed or computed values. */
  provenance?: EntityFieldProvenance | null;
  /** How footers and relation headings summarize a money column (`sum` | `avg` | `none`). */
  moneySummary?: MoneySummaryKind;
  /** Fetchable explanation for a manifest-declared computed value. */
  explanation?: ColumnExplanation | RowColumnExplanation<TData>;
  /** Specialist cell already supplies the relation workbench interaction. */
  provenanceWorkbenchHandled?: boolean;
  /** Override the label in the columns menu. */
  menuLabel?: string;
  className?: string;
  /**
   * The header's painted label when it is shorter than `header` ("Expenses"
   * for "Expense count"). `header` stays the accessible name and tooltip.
   */
  shortHeader?: string;
  /**
   * The column counts one entity's records: its header paints that entity's
   * icon and "#" instead of a label, unless another visible column counts
   * the same entity.
   */
  countOf?: Entity;
  /** Header and column-manager identity, without changing cell link marks. */
  headerEntity?: Entity;
  presentation?: GeneratedListFieldPresentation;
  /**
   * Every value links to one entity's records: the header paints that
   * entity's icon once and each link drops its generic icon
   * (`DenseCellContext`), keeping record images and marks.
   */
  linksTo?: Entity;
  numeric?: boolean;
  /**
   * What the column holds, for its header glyph. Omitted, the header derives
   * it from `linksTo`, `numeric` and the filter config.
   */
  valueKind?: ColumnValueKind;
  mono?: boolean;
  /**
   * A code or identifier (barcode, shortcode): its fitted width stops at the
   * code cap. `mono` alone also sets timestamps and model names, which keep
   * the text cap.
   */
  code?: boolean;
  filterConfig?: FilterConfig;
  /** Deferred values must render their state without invoking data accessors. */
  valueUnavailable?: (row: TData) => boolean;
  /** The cell holds the field's editor, kept while its value is still waiting. */
  editsValue?: boolean;
  /** Public refs rendered by this column, collected once at the table owner. */
  entityRefs?: (row: TData) => readonly EntityRef[];
  /**
   * The width class a shared renderer draws (`COLUMN_KIND_WIDTHS`); other
   * columns derive theirs from cell kind and role.
   */
  widthKind?: ColumnKind;
  /** The row's second line in two-line mode: this column hides from the grid. */
  secondLine?: boolean;
}

/** Types a column's metadata callbacks against the row its column reads. */
export function attachCubbyColumnMeta<TData extends RowData>(
  meta: CubbyColumnMeta<TData>,
): CubbyColumnMeta<TData> {
  return meta;
}

/** A column's value kind, shown as a muted glyph before its header label. */
type ColumnValueKind =
  | "text"
  | "enum"
  | "date"
  | "money"
  | "number"
  | "person"
  | "boolean";

/** A Group by choice the table's header menu can offer for its column. */
interface TableGroupChoice {
  reason?: string | null;
  key: string;
  /** The column the choice groups by; its header offers "Group by". */
  columnId: string;
  label: string;
  /** The choice's cross-platform attribute icon. */
  icon: CrossPlatformIconName;
}

export interface ServerTotals {
  totalCount?: number;
  sums?: Record<string, number>;
}

export interface CubbyTableMeta {
  listActions?: readonly string[];
  /** Server-admitted sorts, including fields without a rendered column. */
  sortFields?: readonly {
    key: string;
    presentation: GeneratedListFieldPresentation;
  }[];
  /** All rows are loaded: filter counts may be computed from this table's row model. */
  completeLocalData?: boolean;
  /** Primary search for a bounded, non-entity list; its key hosts a text accessor. */
  primarySearch?: { key: string; placeholder: string };
  serverTotals?: ServerTotals;
  /** Unselected matching records inside collapsed folded Product groups. */
  closedGroupUnselectedCount?: number;
  /**
   * Filters-menu fields for declared filters no column hosts (a relation
   * scope such as expenses' `productId`); their values ride in
   * `columnFilters` beside the column-hosted ones.
   */
  filterFields?: readonly FilterBarField[];
  rowContentVersion?: unknown;
  /** Semantic server scope, including filters not represented by table controls. */
  valueChangeScope?: string;
  /**
   * The rows still belong to the query this one replaces. They are only a
   * picture: nothing selects, opens, edits, steps through or totals them.
   */
  previousRows?: boolean;
  /** Code-defined layout a "Customized" badge and "Restore default" compare against. */
  defaultLayout?: CubbyDefaultTableLayout;
  /**
   * The member's own column choices, without the columns a grouping hides
   * while its section headers state them. `replace` sets them wholesale.
   */
  memberVisibility?: {
    current: ColumnVisibilityState;
    replace: (next: ColumnVisibilityState) => void;
  };
  /**
   * Stable id for the desktop scroll pane. Routed through meta rather than an
   * RTable prop so every existing call site gets pane scroll restoration
   * without threading a new argument.
   */
  scrollRestorationId?: string;
  /** Group by choices headers may offer, the active one, and its setter. */
  grouping?: {
    choices: readonly TableGroupChoice[];
    active: string | null;
    /** Columns every section header already states; the grid does not repeat them. */
    groupedColumnIds?: readonly string[];
    onChange: (key: string | null) => void;
  };
}

/** Sort eligibility is independent of whether the member shows the column. */
export function sortableFields<TItem extends RowData>(
  table: CubbyTable<TItem>,
): {
  id: string;
  label: string;
  presentation: GeneratedListFieldPresentation | undefined;
  desc: boolean;
}[] {
  if (table.options.enableSorting === false) return [];
  const columns = table.getAllLeafColumns();
  const declared = table.options.meta?.sortFields;
  if (declared && table.options.manualSorting)
    return declared.map(({ key, presentation }) => {
      const column = columns.find((column) => column.id === key);
      return {
        id: key,
        label: presentation.label,
        presentation,
        desc: column
          ? column.getFirstSortDir() === "desc"
          : ["number", "money", "date", "count"].includes(
              presentation.valueType,
            ),
      };
    });
  return columns
    .filter((column) => column.getCanSort())
    .map((column) => ({
      id: column.id,
      label:
        column.columnDef.meta?.presentation?.label ?? mobileColumnLabel(column),
      presentation: column.columnDef.meta?.presentation,
      desc: column.getFirstSortDir() === "desc",
    }));
}

/** A column's declared label, with explicit names for infrastructure columns. */
export function mobileColumnLabel<TItem extends RowData>(
  column: CubbyColumn<TItem, unknown>,
): string {
  const meta = column.columnDef.meta;
  const header = column.columnDef.header;
  if (meta?.menuLabel) return meta.menuLabel;
  if (isNonEmptyHeaderLabel(header)) return header;
  return (
    meta?.presentation?.label ??
    meta?.filterConfig?.label ??
    (meta?.entityColumnRole === "selection"
      ? "Select"
      : meta?.entityColumnRole === "action"
        ? "Actions"
        : "Details")
  );
}

function isNonEmptyHeaderLabel<TItem extends RowData>(
  header: CubbyColumn<TItem, unknown>["columnDef"]["header"],
): header is string {
  return typeof header === "string" && header.trim().length > 0;
}

/**
 * A column header asks the table's filter editor to open one column's editor.
 *
 * The header and the editor render in different subtrees and one editor owns
 * each table: the toolbar's filter bar, or a header-anchored panel when the
 * table has no toolbar. Filter values stay in the table's state. Keyed by the
 * table instance so two tables on a page never cross wires.
 */
type Listener = (columnId: string, anchor?: Element | null) => void;

const listeners = new WeakMap<WeakKey, Set<Listener>>();

export function requestColumnFilterEdit<TData extends RowData>(
  table: CubbyTable<TData>,
  columnId: string,
  /** The header the editor opens beside when no toolbar hosts it. */
  anchor?: Element | null,
) {
  for (const listener of listeners.get(table) ?? []) listener(columnId, anchor);
}

/** Whether some filter editor is listening, so a header offers "Filter…" only when it can open. */
export function hasColumnFilterEditor<TData extends RowData>(
  table: CubbyTable<TData>,
): boolean {
  return (listeners.get(table)?.size ?? 0) > 0;
}

/** A filter editor's subscription to header requests for `table`. */
export function useColumnFilterEditRequests<TData extends RowData>(
  table: CubbyTable<TData>,
  onRequest: Listener,
) {
  useEffect(() => {
    const set = listeners.get(table) ?? new Set<Listener>();
    listeners.set(table, set);
    set.add(onRequest);
    return () => {
      set.delete(onRequest);
    };
  }, [table, onRequest]);
}
