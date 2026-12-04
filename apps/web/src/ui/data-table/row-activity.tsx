import { parseShortcode, type ParsedShortcode } from "@cubby/shared";
import {
  createContext,
  useCallback,
  useContext,
  useSyncExternalStore,
} from "react";

export type RowIdentity = { id: string; parsed: ParsedShortcode | null };

const rowIdentities = new WeakMap<object, RowIdentity | null>();

/**
 * A row's string `id` and its parsed shortcode, read once per row object.
 * Every cell of a mounting row asks; row objects are immutable query data.
 */
export function rowIdentity(row: unknown): RowIdentity | null {
  if (typeof row !== "object" || row === null) return null;
  const cached = rowIdentities.get(row);
  if (cached !== undefined) return cached;
  const id: unknown = "id" in row ? row.id : undefined;
  const identity =
    typeof id === "string" ? { id, parsed: parseShortcode(id) } : null;
  rowIdentities.set(row, identity);
  return identity;
}

type Listeners = Map<string, Set<() => void>>;

const listen = (listeners: Listeners, key: string, listener: () => void) => {
  let keyed = listeners.get(key);
  if (!keyed) {
    keyed = new Set();
    listeners.set(key, keyed);
  }
  keyed.add(listener);
  return () => {
    keyed.delete(listener);
    if (keyed.size === 0 && listeners.get(key) === keyed) listeners.delete(key);
  };
};

const notify = (listeners: Listeners, key: string | null) => {
  if (key === null) return;
  const keyed = listeners.get(key);
  if (!keyed) return;
  for (const listener of keyed) listener();
};

/**
 * Which row of a table is active: the last one hovered or keyboard-focused.
 * Sticky on purpose — leaving a row (say, into the portaled popover one of its
 * rail controls opened) must not unmount that control and close the popover.
 * Listeners are keyed by row and cell, so a change notifies only the previous
 * and the next one, however many rows are mounted.
 */
export function createRowActivityStore() {
  let activeId: string | null = null;
  let activeCell: string | null = null;
  const rowListeners: Listeners = new Map();
  const cellListeners: Listeners = new Map();
  return {
    activate(id: string) {
      if (id === activeId) return;
      const previous = activeId;
      activeId = id;
      notify(rowListeners, previous);
      notify(rowListeners, id);
    },
    isActive: (id: string) => activeId === id,
    /** The last hovered or focused cell, sticky like the active row. */
    activateCell(key: string) {
      if (key === activeCell) return;
      const previous = activeCell;
      activeCell = key;
      notify(cellListeners, previous);
      notify(cellListeners, key);
    },
    isCellActive: (key: string) => activeCell === key,
    subscribeRow: (id: string, listener: () => void) =>
      listen(rowListeners, id, listener),
    subscribeCell: (key: string, listener: () => void) =>
      listen(cellListeners, key, listener),
  };
}

/**
 * Whether a popup opened from a cell rail in `from`'s table is still open.
 * Hovering moves activity only once it closes. Regression: the pointer
 * crossing a neighbour cell on its way to an ⓘ popover (or resting there
 * once the spill-over hid) made that cell active, which unmounted the rail
 * and closed the popover it had just opened.
 */
export const railPopupOpen = (from: Element) =>
  !!from
    .closest("table")
    ?.querySelector("[data-cell-rail] [aria-expanded='true']");

export type RowActivityStore = ReturnType<typeof createRowActivityStore>;

/** One store per table; rows rendered outside a table share a fallback. */
export const RowActivityStoreContext = createContext<RowActivityStore>(
  createRowActivityStore(),
);

/** Whether `rowId` is its table's active row, and how to make it so. */
export function useRowActivity(rowId: string) {
  const store = useContext(RowActivityStoreContext);
  const subscribe = useCallback(
    (listener: () => void) => store.subscribeRow(rowId, listener),
    [store, rowId],
  );
  const active = useSyncExternalStore(
    subscribe,
    () => store.isActive(rowId),
    () => false,
  );
  return { active, activate: () => store.activate(rowId) };
}

const noop = () => {};

/** The surrounding table cell's activity key; null outside a table cell. */
const CellKeyContext = createContext<string | null>(null);

export const CellKeyProvider = CellKeyContext.Provider;

/** One key per cell of a table: its row id and column id. */
export const tableCellKey = (rowId: string, columnId: string) =>
  `${rowId}\u0000${columnId}`;

/**
 * Whether the surrounding cell is the one being worked in (last hovered or
 * focused). Outside a table cell every value counts as active.
 */
export function useCellActive(): boolean {
  const key = useContext(CellKeyContext);
  const store = useContext(RowActivityStoreContext);
  const subscribe = useCallback(
    (listener: () => void) =>
      key === null ? noop : store.subscribeCell(key, listener),
    [store, key],
  );
  return useSyncExternalStore(
    subscribe,
    () => key === null || store.isCellActive(key),
    () => key === null,
  );
}

/**
 * Whether the surrounding table row is the one being worked in (hovered,
 * keyboard-focused, or the inspector's current record). Cells mount their
 * hover-only controls — edit pencil, field explanation, quiet suggestion
 * status — only while this is true: a 50-row related table used to carry
 * ~290 DOM nodes per row, mostly controls nobody could see, and scrolled at
 * ~25 ms per frame. Outside a table row (detail facts, dialogs, cards) there
 * is no provider and controls stay mounted.
 */
const RowActiveContext = createContext(true);

export const RowActiveProvider = RowActiveContext.Provider;

export function useRowActive(): boolean {
  return useContext(RowActiveContext);
}

const COARSE_POINTER = "(pointer: coarse)";

/**
 * One media query for every row: each mounted row and cell rail reads it, and
 * a per-hook `matchMedia` allocated a query and listener per mount. The one
 * change listener stays attached so the cached match never goes stale.
 */
const coarsePointer = (() => {
  let query: MediaQueryList | null | undefined;
  let matches = false;
  const listeners = new Set<() => void>();
  const ensure = () => {
    if (query !== undefined) return;
    query = globalThis.matchMedia?.(COARSE_POINTER) ?? null;
    matches = query?.matches ?? false;
    query?.addEventListener("change", (event) => {
      matches = event.matches;
      for (const listener of listeners) listener();
    });
  };
  return {
    subscribe(listener: () => void) {
      ensure();
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    snapshot() {
      ensure();
      return matches;
    },
  };
})();

/** Touch has no hover, so every row keeps its controls on coarse pointers. */
export function useCoarsePointer(): boolean {
  return useSyncExternalStore(
    coarsePointer.subscribe,
    coarsePointer.snapshot,
    () => false,
  );
}
