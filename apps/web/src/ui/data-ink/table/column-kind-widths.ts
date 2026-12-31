import type { CellFit } from "./cell-fit";

export type ColumnKind =
  | "text"
  | "progress"
  | "state"
  | "activity"
  | "date"
  | "money";

/**
 * Widths belong to the column kind, never the entity: `[full, tight]` px.
 * State and progress (`CONTENT_KINDS`) always take their kind's width and fit
 * their content up to it; a longer reason or progress note ends in an
 * ellipsis. Dates, ages and money fit their content (`NATURAL_KINDS`): the
 * kind width is where they start, never a cap. The record identity takes
 * whatever the pane leaves (`column-layout.ts`).
 */
const COLUMN_KIND_WIDTHS = {
  text: [220, 104],
  progress: [200, 160],
  state: [200, 144],
  activity: [56, 40],
  date: [112, 56],
  money: [104, 104],
} as const satisfies Record<ColumnKind, readonly [number, number]>;

const CONTENT_KINDS: ReadonlySet<ColumnKind> = new Set(["progress", "state"]);
const NATURAL_KINDS: ReadonlySet<ColumnKind> = new Set([
  "activity",
  "date",
  "money",
]);

type KindedMeta = {
  entityColumnRole?: string;
  widthKind?: ColumnKind;
  prose?: boolean;
  code?: boolean;
  linksTo?: string;
  valueKind?: string;
};

/**
 * A column's kind from its shared renderer and value kind. The identity keeps
 * its own fit and pane slack (`column-layout.ts`).
 */
export function columnKindOf(meta: KindedMeta | undefined): ColumnKind | null {
  // A tight text cap held a 120px title at 104px on a 912px pane.
  if (meta?.entityColumnRole === "identity") return null;
  if (meta?.widthKind) return meta.widthKind;
  if (meta?.valueKind === "date") return "date";
  if (meta?.valueKind === "money") return "money";
  if (
    meta?.valueKind === "text" &&
    !meta?.prose &&
    !meta?.code &&
    !meta?.linksTo
  )
    return "text";
  return null;
}

/** A kinded column's starting width, and the most a measured value may claim. */
export function columnKindWidth(kind: ColumnKind, fit: CellFit) {
  const [full, tight] = COLUMN_KIND_WIDTHS[kind];
  const size = fit === "tight" ? tight : full;
  return {
    size,
    // A date or amount clipped to "1w agc" says less than a wider column.
    fitMax: NATURAL_KINDS.has(kind) ? Number.POSITIVE_INFINITY : size,
  };
}

/**
 * Whether a column takes its kind's width: state and progress always do;
 * other kinds only in a tight table, so a table with room fits their measured
 * content.
 */
export const columnUsesKindWidth = (kind: ColumnKind, fit: CellFit) =>
  fit === "tight" || CONTENT_KINDS.has(kind);
