import { createContext, useContext, useSyncExternalStore } from "react";

// One fixed row height per table, chosen by the person's table density:
//
//   comfortable — the Ink two-line row: 34px rows (title over a secondary
//                 subline) under a 28px head on a desktop pointer.
//   dense       — the one-click "Compact" row for bulk editing: 28px
//                 single-line rows under a 28px head.
//
// styles.css owns the same numbers: `--table-row-height` and
// `--table-header-height` default to the touch pair (38px/30px), its desktop
// media block (the same query as `DESKTOP_QUERY`, outside hosted workspaces)
// swaps in 34px/28px, and `[data-table-density="dense"]` swaps in 28px/28px.
// `row` MUST equal the painted row: the virtualizer's spacer math and the
// fast-scroll ghost-row guides key off it, and a mismatch makes them drift
// from the rows.
//
// Phones, coarse pointers and hosted native workspaces always draw the 38px
// touch row: 28px and 34px are below a touch target.
//
// A table cell grows to fit its content, so the class height is only a
// minimum. `cellContentClass` holds every cell's content to the row height
// (centred, overflow clipped) so one stacked cell cannot stretch its row.

/** Single rows, or the title over its subline. */
export type RowLines = "single" | "double";

/** The person's table density; compact is the desktop default. */
export type TableDensity = "comfortable" | "dense" | "photos";

/** Desktop row and head heights in px, mirrored by styles.css. */
export const TABLE_GEOMETRY = {
  comfortable: { row: 34, header: 28 },
  dense: { row: 28, header: 28 },
  photos: { row: 112, header: 28 },
} as const satisfies Record<TableDensity, { row: number; header: number }>;

/** Phones, coarse pointers and hosted workspaces: styles.css's `:root` pair. */
const TOUCH_GEOMETRY = { row: 38, header: 30 } as const;

const DESKTOP_QUERY =
  "(min-width: 48rem) and (hover: hover) and (pointer: fine)";

const NARROW_QUERY = "(width < 48rem)";
type DensityProfile = "desktop" | "regular" | "phone";

// A list mounts many image cells that read the same density. Every reader
// shares these live queries across row mounts and viewport changes.
let queries: { desktop?: MediaQueryList; narrow?: MediaQueryList } | undefined;
function mediaQueries() {
  return (queries ??= {
    desktop: window.matchMedia?.(DESKTOP_QUERY),
    narrow: window.matchMedia?.(NARROW_QUERY),
  });
}

function densityProfile(): DensityProfile {
  if (typeof window === "undefined") return "desktop";
  if (document.documentElement.hasAttribute("data-hosted-workspace"))
    return "regular";
  const media = mediaQueries();
  if (media.narrow?.matches) return "phone";
  return (media.desktop?.matches ?? true) ? "desktop" : "regular";
}

// The person's choice persists per browser; it is a convenience, so an
// unreadable store simply means the default.
const DENSITY_KEY = "cubby.table-density";
const densityListeners = new Set<() => void>();
let chosenDensity: TableDensity | null = null;

function readChosenDensity(): TableDensity {
  if (chosenDensity) return chosenDensity;
  if (typeof window === "undefined") return "dense";
  let stored: string | null = null;
  try {
    stored = localStorage.getItem(DENSITY_KEY);
  } catch {
    // SILENT: storage can be blocked (private mode); the default applies.
  }
  chosenDensity =
    stored === "comfortable" || stored === "photos" ? stored : "dense";
  return chosenDensity;
}

/** Choose every table's density; persisted in this browser. */
export function setTableDensity(next: TableDensity) {
  chosenDensity = next;
  try {
    localStorage.setItem(DENSITY_KEY, next);
  } catch {
    // SILENT: storage can be blocked (private mode); the choice still applies.
  }
  for (const listener of densityListeners) listener();
}

const SINGLE = {
  rowClass: "h-(--table-row-height)",
  cellClass:
    "h-(--table-row-height) px-2 py-0 text-sm leading-(--table-cell-leading)",
  cellContentClass:
    "flex h-(--table-row-height) flex-col justify-center overflow-hidden [contain:strict]",
} as const;

const DOUBLE = {
  rowClass: "h-(--table-row-height-two-line)",
  cellClass:
    "h-(--table-row-height-two-line) px-2 py-0 text-sm leading-(--table-cell-leading)",
  cellContentClass:
    "flex h-(--table-row-height-two-line) flex-col justify-center overflow-hidden [contain:strict]",
} as const;

/** The row and cell classes for one row-lines mode; reads no media. */
export const rowLineClasses = (lines: RowLines) =>
  lines === "double" ? DOUBLE : SINGLE;

/**
 * A table's row geometry. Comfortable rows draw two lines (embedded tables
 * keep one line at the same height); dense rows draw one. `row` is the
 * virtualizer's estimate and `header` the column-head height in px.
 */
function rowDensity(
  { embedded = false }: { embedded?: boolean } = {},
  profile = densityProfile(),
  chosen: TableDensity = readChosenDensity(),
  override?: TableDensity,
) {
  const density =
    override === "photos"
      ? override
      : profile === "desktop"
        ? (override ?? chosen)
        : "comfortable";
  const geometry =
    profile === "desktop"
      ? TABLE_GEOMETRY[density]
      : density === "photos"
        ? { ...TOUCH_GEOMETRY, row: TABLE_GEOMETRY.photos.row }
        : TOUCH_GEOMETRY;
  const double = density === "comfortable" && !embedded;
  return {
    density,
    lines: double ? ("double" as const) : ("single" as const),
    row: geometry.row,
    header: geometry.header,
    sectionHeader: profile === "phone" ? 44 : geometry.header,
    ...(double ? DOUBLE : SINGLE),
  };
}

export type RowDensity = ReturnType<typeof rowDensity>;

function subscribe(onChange: () => void) {
  const { desktop, narrow } = mediaQueries();
  desktop?.addEventListener("change", onChange);
  narrow?.addEventListener("change", onChange);
  densityListeners.add(onChange);
  return () => {
    desktop?.removeEventListener("change", onChange);
    narrow?.removeEventListener("change", onChange);
    densityListeners.delete(onChange);
  };
}

export interface TableDensityOverride {
  density: TableDensity;
  setDensity?: (next: TableDensity) => void;
}

/** Scoped override for preview sandboxes so they don't touch localStorage. */
export const TableDensityOverrideContext =
  createContext<TableDensityOverride | null>(null);

/**
 * `rowDensity` that re-reads when a window crosses the density breakpoint or
 * the person flips the toolbar toggle. The hydrating render keeps the
 * server's compact desktop scale, so streamed rows hydrate at the
 * geometry the server laid out; the stored choice applies next render.
 */
export function useRowDensity(options: { embedded?: boolean }): RowDensity {
  const override = useContext(TableDensityOverrideContext);
  const profile = useSyncExternalStore(
    subscribe,
    densityProfile,
    (): DensityProfile => "desktop",
  );
  const chosen = useSyncExternalStore(
    subscribe,
    readChosenDensity,
    (): TableDensity => "dense",
  );
  return rowDensity(options, profile, chosen, override?.density);
}

/**
 * The table's row lines, for cells that draw a declared secondary line
 * (the identity's second line, a progress meter's block form).
 */
export const RowLinesContext = createContext<RowLines>("single");
