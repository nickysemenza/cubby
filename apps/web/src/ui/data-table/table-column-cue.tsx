import { CaretDownIcon } from "@phosphor-icons/react/dist/csr/CaretDown";
import { CaretRightIcon } from "@phosphor-icons/react/dist/csr/CaretRight";
import type { RowData } from "@tanstack/react-table";
import {
  type ReactNode,
  useEffect,
  useLayoutEffect,
  useRef,
  useSyncExternalStore,
} from "react";

import { Button } from "~/ui/primitives/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "~/ui/primitives/dropdown-menu";

import { TABLE_CUE_WIDTH_VARIABLE } from "./column-layout";
import { columnLabel } from "./data-table-view-options";
import type { CubbyTable } from "./table-features";

/**
 * What a table's grid leaves out of view, published by the table that paints
 * it and read wherever its cue renders: the pane's header row, or a host's
 * heading outside the table.
 */
type ColumnCue = {
  /** All-empty columns the grid leaves out until revealed. */
  empty: readonly string[];
  reveal: (columnIds: readonly string[]) => void;
  /** Forget reveals, so empty columns leave again. */
  reset: () => void;
  /** Columns past the pane's visible end edge. */
  after: number;
  pane: HTMLElement | null;
  /** Cues a host mounted outside the pane; the pane's own steps aside. */
  hosts: number;
};

const CUE_KEYS = [
  "empty",
  "reveal",
  "reset",
  "after",
  "pane",
  "hosts",
] as const satisfies readonly (keyof ColumnCue)[];

type Store = { cue: ColumnCue; listeners: Set<() => void> };

const stores = new WeakMap<WeakKey, Store>();

function storeOf(table: WeakKey): Store {
  const existing = stores.get(table);
  if (existing) return existing;
  const created: Store = {
    cue: {
      empty: [],
      reveal: () => {},
      reset: () => {},
      after: 0,
      pane: null,
      hosts: 0,
    },
    listeners: new Set(),
  };
  stores.set(table, created);
  return created;
}

/** Updates `table`'s cue; unchanged fields notify nobody. */
export function publishColumnCue(table: WeakKey, patch: Partial<ColumnCue>) {
  const store = storeOf(table);
  const changed = CUE_KEYS.some(
    (key) => key in patch && patch[key] !== store.cue[key],
  );
  if (!changed) return;
  store.cue = { ...store.cue, ...patch };
  for (const listener of store.listeners) listener();
}

/** `table`'s current cue, re-read whenever its table publishes. */
export function useColumnCue(table: WeakKey): ColumnCue {
  const store = storeOf(table);
  return useSyncExternalStore(
    (onChange) => {
      store.listeners.add(onChange);
      return () => store.listeners.delete(onChange);
    },
    () => store.cue,
    () => store.cue,
  );
}

function scrollPaneOn(pane: HTMLElement) {
  const reduce = window.matchMedia?.(
    "(prefers-reduced-motion: reduce)",
  )?.matches;
  pane.scrollBy({
    left: Math.round(pane.clientWidth * 0.6),
    behavior: reduce ? "auto" : "smooth",
  });
}

function CueContent<TItem extends RowData>({
  table,
}: {
  table: CubbyTable<TItem>;
}) {
  const cue = useColumnCue(table);
  if (cue.empty.length === 0 && cue.after === 0) return null;
  const emptyColumns = table
    .getVisibleLeafColumns()
    .filter((column) => cue.empty.includes(column.id));
  return (
    <span
      data-table-column-cue=""
      className="inline-flex shrink-0 items-center gap-1 text-xs whitespace-nowrap"
    >
      {emptyColumns.length > 0 && (
        <DropdownMenu>
          <DropdownMenuTrigger
            render={
              <Button
                variant="ghost"
                size="xs"
                className="shrink-0 font-normal text-muted-foreground"
                aria-label={`${emptyColumns.length} empty columns hidden`}
              />
            }
          >
            +{emptyColumns.length} empty
            <CaretDownIcon />
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="min-w-44">
            <DropdownMenuGroup>
              <DropdownMenuLabel>Empty in these rows</DropdownMenuLabel>
              {emptyColumns.map((column) => (
                <DropdownMenuItem
                  key={column.id}
                  onClick={() => cue.reveal([column.id])}
                >
                  {columnLabel(column)}
                </DropdownMenuItem>
              ))}
            </DropdownMenuGroup>
            <DropdownMenuSeparator />
            <DropdownMenuItem onClick={() => cue.reveal(cue.empty)}>
              Show all
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      )}
      {cue.after > 0 && cue.pane && (
        <Button
          variant="ghost"
          size="xs"
          className="shrink-0 gap-0.5 font-normal text-(--link)"
          onClick={() => cue.pane && scrollPaneOn(cue.pane)}
        >
          +{cue.after} {cue.after === 1 ? "column" : "columns"}
          <CaretRightIcon />
        </Button>
      )}
    </span>
  );
}

/**
 * "+N empty" (restorable) and "+N columns ›" (scrolls the pane) for one
 * table: a page list draws it in its header row, and a record page may place
 * it in a section heading. While one is mounted, a record table's own
 * header-row cue steps aside.
 */
export function TableColumnCue<TItem extends RowData>({
  table,
}: {
  table: CubbyTable<TItem>;
}) {
  useEffect(() => {
    const store = storeOf(table);
    publishColumnCue(table, { hosts: store.cue.hosts + 1 });
    return () => publishColumnCue(table, { hosts: store.cue.hosts - 1 });
  }, [table]);
  return <CueContent table={table} />;
}

/** A record table's cue until a heading places `TableColumnCue` instead. */
export function RecordTableCue<TItem extends RowData>({
  table,
}: {
  table: CubbyTable<TItem>;
}) {
  return useColumnCue(table).hosts > 0 ? null : <CueContent table={table} />;
}

/**
 * The end of the pane's header row, pinned while the grid scrolls beneath it;
 * it holds the page list's cue or a record table's yielding one. Its width
 * widens the trailing gutter, so no header stays under it.
 */
export function HeaderRowCue({ children }: { children: ReactNode }) {
  const cue = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const element = cue.current;
    const pane = element?.parentElement?.parentElement;
    if (!element || !pane || !globalThis.ResizeObserver) return;
    const observer = new ResizeObserver(() =>
      pane.style.setProperty(
        TABLE_CUE_WIDTH_VARIABLE,
        `${element.offsetWidth}px`,
      ),
    );
    observer.observe(element);
    return () => {
      observer.disconnect();
      pane.style.removeProperty(TABLE_CUE_WIDTH_VARIABLE);
    };
  }, []);
  return (
    <div className="pointer-events-none sticky top-0 left-0 z-40 h-0 w-full">
      {/* Opaque under the cue, fading over its leading 20px; gone when empty. */}
      <div
        ref={cue}
        className="pointer-events-auto absolute top-0 right-0 flex h-(--table-header-height) items-center bg-[linear-gradient(to_left,var(--card)_calc(100%-20px),transparent)] pr-1 pl-5 empty:hidden"
      >
        {children}
      </div>
    </div>
  );
}
