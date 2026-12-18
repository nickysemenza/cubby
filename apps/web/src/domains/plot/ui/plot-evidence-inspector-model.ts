import type { EntityFieldKind } from "@cubby/schemas/entity-definitions/definition/primitives";

export const EVIDENCE_PAGE_SIZE = 20;
export const EVIDENCE_MAX_COLUMNS = 4;

/** Minimal field shape needed for selecting compact evidence table columns. */
export interface EvidenceFieldCandidate {
  key: string;
  label: string;
  kind: EntityFieldKind;
  reference: { readonly entity: string } | null;
  display: {
    list: boolean;
    listHidden?: boolean;
    listOrder?: number | null;
    columnId?: string;
    multiline?: boolean;
    prose?: boolean;
    format?: string;
  };
}

export interface EvidencePageSummary {
  pageIndex: number;
  pageCount: number;
  start: number;
  end: number;
  hasPrev: boolean;
  hasNext: boolean;
}

const SKIPPED_KEYS = new Set([
  "id",
  "name",
  "title",
  "notes",
  "description",
  "body",
  "image",
  "imageUrl",
  "thumbnail",
]);

function fieldPriority(field: EvidenceFieldCandidate): number {
  if (field.kind === "date" || field.kind === "dateRange") return 0;
  if (field.kind === "number") return 1;
  if (field.reference !== null) return 2;
  if (field.kind === "enum") return 3;
  if (field.kind === "timestamp") return 4;
  if (field.kind === "boolean") return 5;
  if (field.kind === "text") return 6;
  return 7;
}

/**
 * Pick up to `maxColumns` high-signal typed fields from an entity's metadata
 * for the evidence inspector table. The primary record column (`EntityRefLink`)
 * is rendered separately, so identity and heavy prose/json fields are omitted.
 */
export function selectEvidenceColumns<T extends EvidenceFieldCandidate>(
  fields: readonly T[],
  options?: {
    maxColumns?: number;
    /** Optional filter column IDs active in the drill (prioritized if visible). */
    activeFilterIds?: ReadonlySet<string>;
  },
): T[] {
  const maxColumns = options?.maxColumns ?? EVIDENCE_MAX_COLUMNS;
  const activeFilterIds = options?.activeFilterIds;

  const eligible = fields
    .map((field, index) => ({ field, index }))
    .filter(({ field }) => {
      if (!field.display.list || field.display.listHidden) return false;
      if (SKIPPED_KEYS.has(field.key)) return false;
      if (field.kind === "json" || field.kind === "identifier") return false;
      if (field.display.multiline || field.display.prose) return false;
      return true;
    });

  eligible.sort((left, right) => {
    const leftOrder = left.field.display.listOrder ?? Number.MAX_SAFE_INTEGER;
    const rightOrder = right.field.display.listOrder ?? Number.MAX_SAFE_INTEGER;
    if (leftOrder !== rightOrder) return leftOrder - rightOrder;

    const leftActive = activeFilterIds?.has(
      left.field.display.columnId ?? left.field.key,
    )
      ? 0
      : 1;
    const rightActive = activeFilterIds?.has(
      right.field.display.columnId ?? right.field.key,
    )
      ? 0
      : 1;
    if (leftActive !== rightActive) return leftActive - rightActive;

    const leftPriority = fieldPriority(left.field);
    const rightPriority = fieldPriority(right.field);
    if (leftPriority !== rightPriority) return leftPriority - rightPriority;

    return left.index - right.index;
  });

  return eligible.slice(0, maxColumns).map(({ field }) => field);
}

/** Numeric / monetary / duration columns align right with tabular numerals. */
export function isRightAlignedEvidenceField(
  field: Pick<EvidenceFieldCandidate, "kind" | "display">,
): boolean {
  if (field.kind === "number") return true;
  const fmt = field.display.format;
  return (
    fmt === "currency" ||
    fmt === "cents" ||
    fmt === "percent" ||
    fmt === "number"
  );
}

/** Compute display bounds and prev/next availability for a paged evidence table. */
export function computeEvidencePageSummary(opts: {
  pageIndex: number;
  pageSize: number;
  itemCount: number;
  totalCount: number | null;
}): EvidencePageSummary {
  const safePageSize = Math.max(1, opts.pageSize);
  const safePageIndex = Math.max(0, opts.pageIndex);
  const start = opts.itemCount > 0 ? safePageIndex * safePageSize + 1 : 0;
  const end =
    opts.itemCount > 0 ? safePageIndex * safePageSize + opts.itemCount : 0;
  const pageCount =
    opts.totalCount !== null
      ? Math.max(1, Math.ceil(opts.totalCount / safePageSize))
      : opts.itemCount >= safePageSize
        ? safePageIndex + 2
        : safePageIndex + 1;
  const hasPrev = safePageIndex > 0;
  const hasNext =
    opts.totalCount !== null
      ? end < opts.totalCount
      : opts.itemCount >= safePageSize;
  return {
    pageIndex: safePageIndex,
    pageCount,
    start,
    end,
    hasPrev,
    hasNext,
  };
}

/** Step the active keyboard row index within `[0, count - 1]`. */
export function stepEvidenceRowIndex(
  current: number | null,
  direction: 1 | -1,
  count: number,
): number | null {
  if (count <= 0) return null;
  if (current === null) return direction === 1 ? 0 : count - 1;
  return Math.max(0, Math.min(count - 1, current + direction));
}
