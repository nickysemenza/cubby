import { createContext, useSyncExternalStore } from "react";

// One fixed row height per table. A fine-pointer desktop draws 22px rows
// (54px in two-line mode) under a 22px header; phones, coarse pointers and
// hosted native workspaces draw 32px (54px). styles.css owns the same numbers
// as `--table-row-height` and `--table-row-height-two-line`. `row` MUST equal
// the painted row: the virtualizer's spacer math and the fast-scroll ghost-row
// guides key off it, and a mismatch makes them drift from the rows.
//
// A table cell grows to fit its content, so the class height is only a
// minimum. `cellContentClass` holds every cell's content to the row height
// (centred, overflow clipped) so one stacked cell cannot stretch its row.

/** Single rows, or the title over a declared secondary line. */
export type RowLines = "single" | "double";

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
 * A table's row geometry. Embedded tables are always single; `row` is the
 * virtualizer's estimate and `header` the column-head height in px.
 */
export function rowDensity(
  {
    lines = "single",
    embedded = false,
  }: { lines?: RowLines; embedded?: boolean } = {},
  profile = densityProfile(),
) {
  const desktop = profile === "desktop";
  const header = desktop ? 22 : 32;
  const double = lines === "double" && !embedded;
  return {
    lines: double ? ("double" as const) : ("single" as const),
    row: double ? 54 : desktop ? 22 : 32,
    header,
    sectionHeader: profile === "phone" ? 44 : header,
    ...(double ? DOUBLE : SINGLE),
  };
}

export type RowDensity = ReturnType<typeof rowDensity>;

function subscribe(onChange: () => void) {
  const { desktop, narrow } = mediaQueries();
  desktop?.addEventListener("change", onChange);
  narrow?.addEventListener("change", onChange);
  return () => {
    desktop?.removeEventListener("change", onChange);
    narrow?.removeEventListener("change", onChange);
  };
}

/**
 * `rowDensity` that re-reads when a window crosses the density breakpoint.
 * The hydrating render keeps the server's desktop scale, so streamed rows
 * hydrate at the geometry the server laid out; the media applies next render.
 */
export function useRowDensity(options: {
  lines?: RowLines;
  embedded?: boolean;
}): RowDensity {
  const profile = useSyncExternalStore(
    subscribe,
    densityProfile,
    (): DensityProfile => "desktop",
  );
  return rowDensity(options, profile);
}

/**
 * The table's row lines, for cells that draw a declared secondary line
 * (the identity's second line, a progress meter's block form).
 */
export const RowLinesContext = createContext<RowLines>("single");
