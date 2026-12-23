import type { RowData, RowSelectionState } from "@tanstack/react-table";
import { cn } from "cn";

import { CheckIcon } from "~/ui/icons/check.gen";
import {
  Checkbox,
  checkboxClassName,
  checkboxIndicatorClassName,
} from "~/ui/primitives/checkbox";

import type { CubbyCellContext, CubbyColumnDef } from "./table-features";

/**
 * Drop selected row keys that no longer belong to the current canonical
 * result set. TanStack intentionally preserves controlled selection across
 * data replacement; entity actions cannot, because an invisible/deleted row
 * must never remain an executable target.
 */
export function reconcileRowSelection(
  current: RowSelectionState,
  availableRowIds: ReadonlySet<string>,
): RowSelectionState {
  let changed = false;
  const next: RowSelectionState = {};
  for (const [id, selected] of Object.entries(current)) {
    if (selected && availableRowIds.has(id)) {
      next[id] = true;
    } else {
      changed = true;
    }
  }
  return changed ? next : current;
}

function rowDescription(row: unknown, position: number) {
  const name =
    row && typeof row === "object" && "name" in row ? row.name : null;
  return typeof name === "string" && name.trim()
    ? `${position}, ${name}`
    : String(position);
}

/** Tracks the row density; the primitive's `after:` inset keeps the hit target. */
const TABLE_CHECKBOX_CLASS =
  "size-(--table-checkbox-size) [&_svg]:size-(--table-checkbox-glyph)!";

function SelectColumnHeader<T extends RowData>({
  table,
}: Pick<CubbyCellContext<T>, "table">) {
  const closedUnselected = table.options.meta?.closedGroupUnselectedCount ?? 0;
  const allVisibleSelected = table.getIsAllPageRowsSelected();
  const someVisibleSelected = table.getIsSomePageRowsSelected();
  const checked = allVisibleSelected && closedUnselected === 0;
  const indeterminate =
    (someVisibleSelected && !allVisibleSelected) ||
    (allVisibleSelected && closedUnselected > 0);
  return (
    // Wrapper stops propagation since Base UI Checkbox doesn't pass onClick to the DOM element
    <div role="presentation" onClick={(e) => e.stopPropagation()}>
      <Checkbox
        checked={checked}
        indeterminate={indeterminate}
        onCheckedChange={() =>
          table.toggleAllPageRowsSelected(!allVisibleSelected)
        }
        aria-label="Select all"
        className={TABLE_CHECKBOX_CLASS}
      />
    </div>
  );
}

/**
 * Every mounted row draws one, so it is a plain checkbox-role button with the
 * primitive's look: one element and no glyph while unchecked, where the Base
 * UI checkbox mounts a root, a hidden input and its own state machinery.
 */
function SelectColumnCell<T extends RowData>({
  row,
}: Pick<CubbyCellContext<T>, "row">) {
  // A row the table won't select gets no checkbox at all, rather than one
  // that silently ignores the click. `enableRowSelection` can be a
  // predicate (a tree whose children belong to a different entity than the
  // bulk actions target — see `EntityListTreeConfig.rowIsEntity`).
  if (!row.getCanSelect()) return null;
  const selected = row.getIsSelected();
  return (
    <button
      type="button"
      // oxlint-disable-next-line jsx-a11y/prefer-tag-over-role -- A native checkbox input cannot hold the check glyph; Base UI's checkbox is the same role on a non-input element.
      role="checkbox"
      aria-checked={selected}
      aria-label={`Select row ${rowDescription(row.original, row.index + 1)}`}
      data-slot="checkbox"
      data-checked={selected ? "" : undefined}
      data-unchecked={selected ? undefined : ""}
      className={cn(checkboxClassName, TABLE_CHECKBOX_CLASS)}
      onClick={(e) => {
        e.stopPropagation();
        row.getToggleSelectedHandler({ selectChildren: false })({
          target: { checked: !selected },
          nativeEvent: e.nativeEvent,
        });
      }}
    >
      {selected && (
        <span
          data-slot="checkbox-indicator"
          className={checkboxIndicatorClassName}
        >
          <CheckIcon />
        </span>
      )}
    </button>
  );
}

/**
 * Builds the leading row-selection checkbox column shared by every entity list.
 *
 * Range behavior comes from TanStack v9: both the header's Base UI checkbox and
 * the row's button hand the table handler a checkbox-shaped event carrying the
 * native initiating event, whose modifier keys mark a range.
 */
export function buildSelectColumn<T extends RowData>(): CubbyColumnDef<T> {
  return {
    id: "select",
    // flexRender treats these callbacks as component types. Column metadata
    // can refresh while a checkbox holds focus; keep its type stable.
    header: SelectColumnHeader,
    cell: SelectColumnCell,
    enableSorting: false,
    enableHiding: false,
    enablePinning: false,
    enableResizing: false,
    meta: { entityColumnRole: "selection" },
    size: 32,
    minSize: 32,
    maxSize: 32,
  };
}
