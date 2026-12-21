import type { RowData } from "@tanstack/react-table";
import { useState } from "react";

import { ResetIcon } from "~/ui/icons/reset.gen";
import { Button } from "~/ui/primitives/button";
import { Checkbox } from "~/ui/primitives/checkbox";
import { Input } from "~/ui/primitives/input";

import {
  applyColumnLayout,
  isLockedColumn,
  isLiveTableLayoutCustomized,
} from "./column-layout";
import { FieldPresentationMark } from "./column-presentation";
import type {
  CubbyColumn as Column,
  CubbyTable as Table,
} from "./table-features";
import { mobileColumnLabel } from "./table-meta";

const isStringHeader = (value: unknown): value is string =>
  typeof value === "string";

/** Shared column display label used across column menus and headers. */
function columnLabel<TData extends RowData>(
  column: Column<TData, unknown>,
): string {
  const header = column.columnDef.header;
  return isStringHeader(header) ? header : mobileColumnLabel(column);
}

/** Simple checkbox toggle list for showing/hiding columns and restoring defaults. */
export function ColumnVisibilityList<TData extends RowData>({
  table,
}: {
  table: Table<TData>;
}) {
  const [query, setQuery] = useState("");
  const needle = query.trim().toLowerCase();
  const toggleable = table
    .getAllLeafColumns()
    .filter((column) => !isLockedColumn(column) && column.getCanHide());
  const visible = toggleable.filter((column) =>
    needle ? columnLabel(column).toLowerCase().includes(needle) : true,
  );
  const defaults = table.options.meta?.defaultLayout;
  const isCustomized = isLiveTableLayoutCustomized(table);

  return (
    <div className="space-y-2 p-1">
      {toggleable.length > 8 && (
        <Input
          type="search"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          placeholder="Find column…"
          aria-label="Find column"
          className="h-8 text-xs"
        />
      )}
      <div className="max-h-72 space-y-0.5 overflow-y-auto">
        {visible.map((column) => {
          const label = columnLabel(column);
          const shown = column.getIsVisible();
          return (
            <label
              key={column.id}
              className="flex min-h-7 cursor-pointer items-center gap-2 rounded-sm px-1.5 py-1 text-xs hover:bg-muted"
            >
              <Checkbox
                checked={shown}
                onCheckedChange={(checked) =>
                  column.toggleVisibility(Boolean(checked))
                }
                aria-label={shown ? `Hide ${label}` : `Show ${label}`}
              />
              <FieldPresentationMark meta={column.columnDef.meta} />
              <span className="min-w-0 flex-1 truncate">{label}</span>
            </label>
          );
        })}
        {visible.length === 0 && (
          <p className="px-1.5 py-2 text-xs text-muted-foreground">
            No matching columns
          </p>
        )}
      </div>
      {defaults && (
        <div className="border-t border-border pt-2">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="h-7 w-full justify-start gap-1.5 text-xs text-muted-foreground hover:text-foreground"
            disabled={!isCustomized}
            onClick={() => applyColumnLayout(table, defaults)}
          >
            <ResetIcon className="size-3.5" />
            Restore default layout
          </Button>
        </div>
      )}
    </div>
  );
}
