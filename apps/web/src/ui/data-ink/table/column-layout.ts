import { closestCenter, type KeyboardCoordinateGetter } from "@dnd-kit/core";
import { arrayMove } from "@dnd-kit/sortable";
import type {
  CellData,
  ColumnOrderState,
  ColumnPinningState,
  ColumnSizingState,
  ColumnVisibilityState,
  RowData,
} from "@tanstack/react-table";
import {
  type CSSProperties,
  type Dispatch,
  type SetStateAction,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
} from "react";

import {
  createDndAnnouncements,
  cubbyDndScreenReaderInstructions,
} from "~/ui/forms/accessibility";
import { useCubbyDndSensors } from "~/ui/forms/sensors";

import type { CellFit } from "./cell-fit";
import {
  type ColumnKind,
  columnKindOf,
  columnKindWidth,
  columnUsesKindWidth,
} from "./column-kind-widths";
import { useRowDensity } from "./density";
import {
  materializeCubbyColumns,
  type CubbyColumnCollection,
  type CubbyColumnDef,
  type CubbyTable,
} from "./table-features";
import type { CubbyColumnMeta, EntityColumnRole } from "./table-meta";

type MaterializedColumnDef<TData extends RowData> = CubbyColumnDef<
  TData,
  CellData
>;

/** A count's "#" header over "12" paints about 33px. */
export const MIN_COLUMN_WIDTH = 32;

/** Structural roles that always lead the desktop table in this order. */
const LOCKED_START_COLUMN_ROLES: readonly EntityColumnRole[] = [
  "selection",
  "image",
];

/**
 * Structural columns that always trail the desktop table.
 *
 * The row-actions menu is the one control that must stay findable in the same
 * place on every table, so it is not the user's to move: it is force-ordered
 * last, pinned to the `end` region (which also keeps it reachable on a
 * horizontally scrolled table) and appended AFTER any column the user pinned
 * there themselves. Left as an ordinary center column it was draggable, and one
 * drag stranded it mid-table for good.
 */
const LOCKED_END_COLUMN_ROLES: readonly EntityColumnRole[] = ["action"];

type RoleBearingColumn = {
  id: string;
  columnDef: { meta?: { entityColumnRole?: EntityColumnRole } };
};

function isLockedRole(role: EntityColumnRole | undefined) {
  return (
    role != null &&
    (LOCKED_START_COLUMN_ROLES.includes(role) ||
      LOCKED_END_COLUMN_ROLES.includes(role))
  );
}

/** Either end's structural columns: never dragged, hidden, or re-pinned. */
export function isLockedColumn(column: RoleBearingColumn) {
  return isLockedRole(column.columnDef.meta?.entityColumnRole);
}

/**
 * Re-sorts an id list so the locked-end columns trail it, preserving the order
 * of everything else. A placement appends to its region, and a saved view's
 * layout is hand-written — this keeps either from outranking the actions menu.
 */
function withLockedEndLast<TData extends RowData>(
  table: CubbyTable<TData>,
  ids: readonly string[],
) {
  const lockedEnd = new Set(
    table
      .getAllLeafColumns()
      .filter((column) => {
        const role = column.columnDef.meta?.entityColumnRole;
        return role != null && LOCKED_END_COLUMN_ROLES.includes(role);
      })
      .map((column) => column.id),
  );
  return [
    ...ids.filter((id) => !lockedEnd.has(id)),
    ...ids.filter((id) => lockedEnd.has(id)),
  ];
}

type ColumnRegion = "start" | "center" | "end";

function columnRegion(column: {
  getIsPinned: () => false | "start" | "end";
}): ColumnRegion {
  return column.getIsPinned() || "center";
}

/**
 * One user change to the live column layout.
 *
 * - `reorder`: move `id` onto `over`'s slot inside their shared region (header
 *   drag, move earlier/later). A cross-region pair is rejected.
 * - `place`: put `id` in `region` — onto `over`'s slot when given, else at the
 *   end of a pinned region (pin) or back in its own `columnOrder` slot among
 *   the unpinned columns (unpin).
 */
type ColumnMove =
  | { kind: "reorder"; id: string; over: string }
  | { kind: "reorder-group"; id: string; over: string }
  | { kind: "place"; id: string; region: ColumnRegion; over?: string };

/** A layout cannot split a declared group, even when an old view interleaves it. */
function contiguousOrder(
  ids: readonly string[],
  groupFor: (id: string) => string | undefined,
) {
  const groups = new Map<string, string[]>();
  for (const id of ids) {
    const group = groupFor(id);
    if (!group) continue;
    const members = groups.get(group);
    if (members) members.push(id);
    else groups.set(group, [id]);
  }
  return ids.flatMap((id) => {
    const group = groupFor(id);
    if (!group) return [id];
    const members = groups.get(group);
    groups.delete(group);
    return members ?? [];
  });
}

/**
 * Each region's columns in display order. Pinned regions follow
 * `columnPinning`, the center follows `columnOrder` — the same sources the
 * header renders from, so every surface lists one order.
 */
function columnsByRegion<TData extends RowData>(table: CubbyTable<TData>) {
  return {
    start: table.getStartLeafColumns(),
    center: table.getCenterLeafColumns(),
    end: table.getEndLeafColumns(),
  };
}

/**
 * `ids` with `id` moved onto `over`'s slot: `arrayMove` within one region,
 * otherwise inserted before `over`, or appended when there is none.
 */
function placed(
  ids: readonly string[],
  id: string,
  over: string | undefined,
  sameRegion: boolean,
) {
  if (sameRegion && over !== undefined && ids.includes(id)) {
    return arrayMove([...ids], ids.indexOf(id), ids.indexOf(over));
  }
  const rest = ids.filter((item) => item !== id);
  const index = over === undefined ? -1 : rest.indexOf(over);
  rest.splice(index < 0 ? rest.length : index, 0, id);
  return rest;
}

/** The move's columns and regions, or nothing when the policy rejects it. */
function allowedMove<TData extends RowData>(
  table: CubbyTable<TData>,
  move: ColumnMove,
) {
  const column = table.getColumn(move.id);
  const target =
    move.over === undefined ? undefined : table.getColumn(move.over);
  if (!column || isLockedColumn(column) || move.id === move.over) return;
  if (target && isLockedColumn(target)) return;
  if (move.kind !== "place" && !target) return;
  const region = columnRegion(column);
  const landing = move.kind === "place" ? move.region : region;
  if (target && columnRegion(target) !== landing) return;
  return { column, target, region, landing };
}

/**
 * The single writer of user column-layout changes. Locked structural columns
 * are never the subject or the target of a move, and the locked-end columns
 * stay last in the `end` region.
 *
 * A pinned region's order lives only in `columnPinning`; the center's lives in
 * `columnOrder`, which keeps a pinned column's center slot so unpinning returns
 * it there. Regression: a pinned reorder was once read back from
 * `columnOrder`, so the Columns dialog disagreed with the header and the next
 * placement reverted it. A same-region move uses `arrayMove`, which is where
 * dnd-kit's sortable preview shows the dragged column landing.
 */
export function moveColumn<TData extends RowData>(
  table: CubbyTable<TData>,
  move: ColumnMove,
) {
  const resolved = allowedMove(table, move);
  if (!resolved) return;
  const { column, target, region, landing } = resolved;
  const group = column.columnDef.meta?.columnGroup;
  const targetGroup = target?.columnDef.meta?.columnGroup;
  // Ordinary drags reorder within a band. Only an explicit band move may
  // cross its boundary; pinning any member moves the whole band atomically.
  if (move.kind === "reorder" && group !== targetGroup) return;
  if (move.kind === "place" && target && group !== targetGroup) return;
  if (move.kind === "reorder-group" && group === targetGroup && group) return;
  const regionColumns = columnsByRegion(table)[region];
  const members = regionColumns
    .filter((item) =>
      group
        ? item.columnDef.meta?.columnGroup === group
        : item.id === column.id,
    )
    .map((item) => item.id);
  const moving =
    move.kind === "reorder-group" || region !== landing ? members : [column.id];
  const moveIds = (ids: readonly string[]) => {
    if (moving.length === 1 && move.kind !== "reorder-group")
      return placed(ids, column.id, target?.id, region === landing);
    const rest = ids.filter((id) => !moving.includes(id));
    const targetMembers = targetGroup
      ? rest.filter(
          (id) =>
            table.getColumn(id)?.columnDef.meta?.columnGroup === targetGroup,
        )
      : target
        ? [target.id]
        : [];
    const backwards = ids.indexOf(column.id) > ids.indexOf(target?.id ?? "");
    const anchor = backwards ? targetMembers[0] : targetMembers.at(-1);
    const index = anchor
      ? rest.indexOf(anchor) + (backwards ? 0 : 1)
      : rest.length;
    rest.splice(index, 0, ...moving);
    return rest;
  };
  const pinning = table.state.columnPinning;
  const pins = { start: pinning.start ?? [], end: pinning.end ?? [] };
  const sameRegion = region === landing;
  if (!sameRegion && region !== "center") {
    pins[region] = pins[region].filter((id) => !moving.includes(id));
  }
  if (landing !== "center") {
    pins[landing] = moveIds(pins[landing]);
  } else if (target) {
    const order = table.getAllLeafColumns().map(({ id }) => id);
    // oxlint-disable-next-line eslint/no-restricted-properties -- column-layout owns column order changes.
    table.setColumnOrder(moveIds(order));
  }
  if (sameRegion && region === "center") return;
  // oxlint-disable-next-line eslint/no-restricted-properties -- column-layout owns column pinning changes.
  table.setColumnPinning({
    start: pins.start,
    end: withLockedEndLast(table, pins.end),
  });
}

/**
 * Steps to the neighbouring column in painted order and centres the dragged
 * header on it, so `closestCenter` resolves exactly that column. dnd-kit's
 * sortable default aligns edges, and a wide header aligned with a narrower
 * column (a collapsed empty one) centres past it onto the next.
 * Vertical keys walk the customizer's list.
 */
const columnKeyboardCoordinates: KeyboardCoordinateGetter = (
  event,
  { context },
) => {
  const vertical = event.code === "ArrowDown" || event.code === "ArrowUp";
  const step =
    event.code === "ArrowRight" || event.code === "ArrowDown"
      ? 1
      : event.code === "ArrowLeft" || event.code === "ArrowUp"
        ? -1
        : 0;
  const { active, over, collisionRect, droppableRects } = context;
  if (step === 0 || !active || !collisionRect) return undefined;
  event.preventDefault();
  const edge = vertical ? "top" : "left";
  const ordered = context.droppableContainers
    .getEnabled()
    .flatMap((container) => {
      const rect = droppableRects.get(container.id);
      return rect ? [{ id: container.id, rect }] : [];
    })
    .sort((a, b) => a.rect[edge] - b.rect[edge]);
  const index = ordered.findIndex(
    (entry) => entry.id === (over?.id ?? active.id),
  );
  const target = index === -1 ? undefined : ordered[index + step];
  if (!target) return undefined;
  // Sensor coordinates are the dragged rect's top-left in droppable-rect
  // space, as dnd-kit's own getter returns them.
  const { rect } = target;
  return {
    x: rect.left + (rect.width - collisionRect.width) / 2,
    y: rect.top + (rect.height - collisionRect.height) / 2,
  };
};

export function useColumnLayoutDndProps(targetNoun: string) {
  const sensors = useCubbyDndSensors({
    touchDelay: 150,
    touchTolerance: 5,
    keyboardCoordinates: columnKeyboardCoordinates,
  });
  // dnd-kit's default `DndDescribedBy-<n>` id comes from a module-level counter
  // that advances differently on the server and the client, so every sortable
  // handle's `aria-describedby` hydration-mismatches. `useId` is tree-stable
  // across SSR and hydration; dnd-kit uses a provided `id` verbatim.
  const id = `DndDescribedBy-${useId()}`;
  return {
    id,
    sensors,
    collisionDetection: closestCenter,
    accessibility: {
      container: globalThis.document?.body,
      screenReaderInstructions: cubbyDndScreenReaderInstructions,
      announcements: createDndAnnouncements({
        item: (column) => `${column} column`,
        target: (column) => `${column} ${targetNoun}`,
      }),
    },
  };
}

/** In page lists the pinned identity starts after the photo columns. */
export function usePhotoGalleryPinning<TItem extends RowData>(
  table: CubbyTable<TItem>,
  embedded: boolean,
) {
  const leaves = table.getAllLeafColumns();
  const primaryId = leaves.find(
    (column) => column.columnDef.meta?.entityColumnRole === "image",
  )?.id;
  const galleryId = leaves.find(
    (column) => column.columnDef.meta?.entityColumnRole === "gallery",
  )?.id;

  const primaryPinned =
    primaryId !== undefined &&
    (table.state.columnPinning.start ?? []).includes(primaryId);
  const appliedGallery = useRef<string | undefined>(undefined);
  useLayoutEffect(() => {
    const next = !embedded && primaryPinned ? galleryId : undefined;
    if (!embedded && !primaryPinned && appliedGallery.current === galleryId)
      return;
    const previous = appliedGallery.current;
    if (previous === next) return;
    appliedGallery.current = next;
    // oxlint-disable-next-line eslint/no-restricted-properties -- column-layout owns column pinning changes.
    table.setColumnPinning((current) => {
      const start = (current.start ?? []).filter((id) => id !== previous);
      const primaryIndex = primaryId ? start.indexOf(primaryId) : -1;
      return {
        ...current,
        start:
          next && primaryIndex >= 0 && !start.includes(next)
            ? start.toSpliced(primaryIndex + 1, 0, next)
            : start,
      };
    });
  }, [embedded, galleryId, primaryId, primaryPinned, table]);
}

/**
 * Applies an order on its own, or a complete layout for a saved view or reset.
 */
export function applyColumnLayout<TData extends RowData>(
  table: CubbyTable<TData>,
  layout:
    | CubbyDefaultTableLayout
    | Pick<CubbyDefaultTableLayout, "columnOrder">,
) {
  const groupFor = (id: string) =>
    table.getColumn(id)?.columnDef.meta?.columnGroup;
  const order = contiguousOrder(
    [
      ...new Set([
        ...layout.columnOrder,
        ...table.getAllLeafColumns().map((column) => column.id),
      ]),
    ],
    groupFor,
  );
  const pinning = "columnPinning" in layout ? layout.columnPinning : undefined;
  const start = pinning?.start ?? [];
  const end = pinning?.end ?? [];
  // The first pinned member chooses the region for its whole group.
  const startGroups = new Set(start.map(groupFor).filter(Boolean));
  const endGroups = new Set(
    end.map(groupFor).filter((group) => group && !startGroups.has(group)),
  );
  const pinned = (
    ids: readonly string[],
    groups: ReadonlySet<string | undefined>,
  ) =>
    contiguousOrder(
      [
        ...new Set([
          ...ids,
          ...order.filter((id) => {
            const group = groupFor(id);
            return group !== undefined && groups.has(group);
          }),
        ]),
      ],
      groupFor,
    );
  // oxlint-disable-next-line eslint/no-restricted-properties -- column-layout owns column order changes.
  table.setColumnOrder(withLockedEndLast(table, order));
  if (!("columnPinning" in layout)) return;
  // oxlint-disable-next-line eslint/no-restricted-properties -- column-layout owns column pinning changes.
  table.setColumnPinning({
    start: pinned(start, startGroups),
    end: withLockedEndLast(
      table,
      pinned(
        end.filter((id) => !startGroups.has(groupFor(id))),
        endGroups,
      ),
    ),
  });
  const member = table.options.meta?.memberVisibility;
  if (member) member.replace(layout.columnVisibility);
  else table.setColumnVisibility(layout.columnVisibility);
  table.setColumnSizing(layout.columnSizing);
}

/** Adopt a freshly loaded default while the current order still follows the old one. */
export function followDefaultColumnOrder<TData extends RowData>(
  table: CubbyTable<TData>,
  previous: readonly string[],
  next: string[],
) {
  const current = table.atoms.columnOrder.get();
  if (
    current?.length === previous.length &&
    current.every((id, index) => id === previous[index])
  ) {
    applyColumnLayout(table, { columnOrder: next });
  }
}

function columnIdHash(id: string) {
  let hash = 0;
  for (let index = 0; index < id.length; index += 1) {
    hash = (hash * 31 + id.charCodeAt(index)) | 0;
  }
  return Math.abs(hash).toString(36);
}

/** Collision-resistant CSS custom property shared by every column surface. */
type ColumnWidthVariable = `--cubby-column-${string}`;
type ColumnWidthVariables = CSSProperties &
  Partial<Record<ColumnWidthVariable, string>>;

function columnWidthVariable(id: string): ColumnWidthVariable {
  const readable = id.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 32);
  return `--cubby-column-${readable}-${columnIdHash(id)}`;
}

function isNonEmptyColumnHeader(header: unknown): header is string {
  return typeof header === "string" && header.trim().length > 0;
}

export function columnWidthValue(id: string, variables?: ColumnWidthVariables) {
  const variable = columnWidthVariable(id);
  return variables?.[variable] ?? `var(${variable})`;
}

/** Sticky insets share the same painted widths as cells. */
export function columnOffsetValue(
  columns: readonly { id: string }[],
  id: string,
  side: "start" | "end",
  variables?: ColumnWidthVariables,
) {
  const index = columns.findIndex((column) => column.id === id);
  return offsetAt(columns, index, side, variables);
}

function offsetAt(
  columns: readonly { id: string }[],
  index: number,
  side: "start" | "end",
  variables?: ColumnWidthVariables,
) {
  const preceding =
    side === "start" ? columns.slice(0, index) : columns.slice(index + 1);
  return preceding.length === 0
    ? "0px"
    : `calc(${preceding.map((column) => columnWidthValue(column.id, variables)).join(" + ")})`;
}

/** The header, cells, and footer use the same sticky edges. */
export function pinnedColumnPosition<TData extends RowData>(
  table: Pick<
    CubbyTable<TData>,
    "getStartVisibleLeafColumns" | "getEndVisibleLeafColumns"
  >,
  column: { id: string; getIsPinned: () => false | "start" | "end" },
) {
  const pinned = column.getIsPinned();
  if (!pinned) return { pinned };
  const columns =
    pinned === "start"
      ? table.getStartVisibleLeafColumns()
      : table.getEndVisibleLeafColumns();
  const index = columns.findIndex((candidate) => candidate.id === column.id);
  const boundary =
    pinned === "start" && index === columns.length - 1
      ? "table-pinned-boundary-start"
      : pinned === "end" && index === 0
        ? "table-pinned-boundary-end"
        : undefined;
  const offset = offsetAt(columns, index, pinned);
  return {
    pinned,
    boundary,
    inset:
      pinned === "start"
        ? { insetInlineStart: offset }
        : { insetInlineEnd: offset },
  };
}

type TableWidthColumn = {
  id: string;
  getSize: () => number;
  getIsPinned?: () => false | "start" | "end";
  columnDef: {
    header?: unknown;
    minSize?: number;
    maxSize?: number;
    meta?: {
      entityColumnRole?: EntityColumnRole;
      /** A sentence column: fits its text beyond the short-text cap. */
      prose?: boolean;
      numeric?: boolean;
      code?: boolean;
      linksTo?: string;
      valueKind?: string;
      widthKind?: ColumnKind;
    };
  };
};

/** Value kinds whose content has a natural fixed width; slack never widens them. */
const FIXED_WIDTH_KINDS = new Set([
  "boolean",
  "date",
  "number",
  "money",
  "enum",
]);

/**
 * The widest a fitted column paints, by what it holds: a record title stops
 * at 240px, a column of links to one entity at 168px, free text at 160px and
 * a code at 96px. Quantities, money, dates and enum labels keep their natural
 * width, so an enum label is never clipped. A person's resize still reaches
 * `maxSize`.
 */
const FULL_FIT_MAX = {
  identity: 240,
  text: 160,
  link: 168,
  code: 96,
  prose: 480,
} as const;

/** The same caps in a tight table; pane slack still grows past them. */
const TIGHT_FIT_MAX = {
  identity: 176,
  text: 104,
  link: 104,
  code: 88,
  prose: 200,
} as const satisfies Record<keyof typeof FULL_FIT_MAX, number>;

function kindFitMax(meta: TableWidthColumn["columnDef"]["meta"], fit: CellFit) {
  const caps = fit === "tight" ? TIGHT_FIT_MAX : FULL_FIT_MAX;
  if (meta?.entityColumnRole === "identity") return caps.identity;
  if (meta?.prose) return caps.prose;
  const kind = meta?.valueKind;
  if (meta?.numeric || (kind !== undefined && FIXED_WIDTH_KINDS.has(kind)))
    return Number.POSITIVE_INFINITY;
  if (meta?.code) return caps.code;
  if (meta?.linksTo) return caps.link;
  return caps.text;
}

function columnFitMax(column: TableWidthColumn, fit: CellFit) {
  return Math.min(
    column.columnDef.maxSize ?? Number.POSITIVE_INFINITY,
    Math.max(
      kindFitMax(column.columnDef.meta, fit),
      column.columnDef.minSize ?? 0,
    ),
  );
}

/** Trailing gutter width variable; it takes whatever the columns cannot use. */
const SPACER_WIDTH_VARIABLE: ColumnWidthVariable = "--cubby-column-spacer";
export const spacerWidthValue = `var(${SPACER_WIDTH_VARIABLE}, 0px)`;

/**
 * Shares `slack` across `candidates` in proportion to configured width, each
 * column capped at `cap`; returns what no column could take.
 */
function distributeSlack(
  widths: Record<string, number>,
  candidates: readonly TableWidthColumn[],
  slack: number,
  cap: (column: TableWidthColumn) => number,
) {
  const weight = (column: TableWidthColumn) => column.getSize();
  let remaining = slack;
  let pool = candidates;
  while (remaining > 0 && pool.length > 0) {
    const totalWeight = pool.reduce((total, column) => {
      return total + weight(column);
    }, 0);
    if (totalWeight <= 0) break;
    let distributed = 0;
    const open: TableWidthColumn[] = [];
    for (const column of pool) {
      const share = Math.floor((remaining * weight(column)) / totalWeight);
      const room = cap(column) - (widths[column.id] ?? 0);
      const grant = Math.max(0, Math.min(share, room));
      widths[column.id] = (widths[column.id] ?? 0) + grant;
      distributed += grant;
      if (grant === share) open.push(column);
    }
    remaining -= distributed;
    // Nothing capped this round: the floor remainder is sub-pixel noise.
    if (open.length === pool.length || distributed === 0) break;
    pool = open;
  }
  return remaining;
}

/** Below this pane share the pinned identity yields width to the facts beside it. */
const PINNED_IDENTITY_PANE_SHARE = 0.45;
const PINNED_IDENTITY_MIN = 120;

/**
 * Pinned columns never scroll, so on a narrow pane (an open inspector, a small
 * window) the identity must leave the facts room to scroll past it.
 */
function pinnedIdentityCap(
  column: TableWidthColumn,
  columns: readonly TableWidthColumn[],
  availableWidth: number,
) {
  if (
    availableWidth <= 0 ||
    column.columnDef.meta?.entityColumnRole !== "identity" ||
    !column.getIsPinned?.()
  )
    return Number.POSITIVE_INFINITY;
  const lockedWidth = columns
    .filter((candidate) => isLockedColumn(candidate))
    .reduce((total, candidate) => total + candidate.getSize(), 0);
  return Math.max(
    PINNED_IDENTITY_MIN,
    Math.floor(availableWidth * PINNED_IDENTITY_PANE_SHARE) - lockedWidth,
  );
}

/**
 * Resolves the widths the browser should paint without mutating TanStack's own
 * column-sizing state. A user's deliberate resize remains the source of truth
 * (`userSized` columns never receive slack). A measured width stops at the
 * column's fit maximum. Pane slack goes first to the record identity, up to
 * its whole measured title, then to columns whose value is wider than their
 * cap, up to that value. What is left goes to the trailing spacer, so row
 * rules reach the pane's edge and no fact column stretches past its content.
 *
 * Regressions: all slack used to go to one column past its maxSize, so a
 * three-column table (Product Categories) painted a 1200px name beside
 * crammed facts; spreading slack evenly then widened every free-text column
 * while the title it exists for stayed truncated; a 560px title then pushed
 * the facts beside it off the pane; and a reference column grew to one long
 * sampled name, painting a 290px column of dashes while the facts after it
 * were cut. Growth past a cap therefore spends only room nothing else needs.
 */
export function resolvedTableColumnWidths(
  columns: readonly TableWidthColumn[],
  availableWidth: number,
  userSized: ReadonlySet<string> = new Set(),
  measured: Readonly<Record<string, number>> = {},
  collapsed: ReadonlySet<string> = new Set(),
  cellFit: CellFit = "full",
) {
  const widths: Record<string, number> = {};
  let configuredWidth = 0;
  for (const column of columns) {
    const width = collapsed.has(column.id)
      ? 0
      : isLockedColumn(column) || userSized.has(column.id)
        ? column.getSize()
        : Math.min(
            fittedWidth(column, measured[column.id], cellFit),
            pinnedIdentityCap(column, columns, availableWidth),
          );
    widths[column.id] = width;
    configuredWidth += width;
  }
  const maxSize = (column: TableWidthColumn) =>
    column.columnDef.maxSize ?? Number.POSITIVE_INFINITY;
  const isIdentity = (column: TableWidthColumn) =>
    column.columnDef.meta?.entityColumnRole === "identity";
  const growable = columns.filter(
    (column) =>
      !isLockedColumn(column) &&
      !userSized.has(column.id) &&
      !collapsed.has(column.id),
  );
  const facts = growable.filter((column) => !isIdentity(column));
  let remaining = Math.floor(availableWidth - configuredWidth);
  const grow = (
    candidates: readonly TableWidthColumn[],
    cap: (column: TableWidthColumn) => number,
  ) => {
    remaining = distributeSlack(widths, candidates, remaining, cap);
  };
  // The title first, to its whole measured width.
  grow(growable.filter(isIdentity), (column) =>
    Math.min(
      maxSize(column),
      Math.max(columnFitMax(column, "full"), measured[column.id] ?? 0),
    ),
  );
  // Then every value cut by its cap.
  grow(
    facts.filter((column) => (measured[column.id] ?? 0) > widths[column.id]!),
    (column) => Math.min(maxSize(column), measured[column.id] ?? 0),
  );
  // Prose takes what is left. An operational table with no identity column
  // lets its text columns absorb it instead of painting a wide empty spacer.
  const hasIdentity = columns.some(
    (column) => isIdentity(column) && !collapsed.has(column.id),
  );
  grow(
    facts.filter(
      (column) =>
        !column.columnDef.meta?.numeric &&
        (hasIdentity
          ? column.columnDef.meta?.prose === true
          : !column.getIsPinned?.()),
    ),
    maxSize,
  );
  return { widths, spacer: Math.max(0, remaining) };
}

/** A column's width before pane slack: its content, up to its kind's cap. */
function fittedWidth(
  column: TableWidthColumn,
  measured: number | undefined,
  cellFit: CellFit,
) {
  const { columnDef } = column;
  const kind = columnKindOf(columnDef.meta);
  const kindWidth =
    kind !== null && columnUsesKindWidth(kind, cellFit)
      ? columnKindWidth(kind, cellFit)
      : null;
  const fitMax = kindWidth?.fitMax ?? columnFitMax(column, cellFit);
  let width =
    measured !== undefined
      ? Math.min(measured, fitMax)
      : (kindWidth?.size ??
        (cellFit === "tight"
          ? Math.min(column.getSize(), fitMax)
          : column.getSize()));
  // Respect explicit minSize floors so narrow sampled rows (e.g. parent
  // rows in a tree table) never crush a column below its declared minimum.
  width = Math.max(width, columnDef.minSize ?? 0);
  // A short sampled amount or a tight table never takes money below
  // its floor; an embedded table clipped "Cost" to "C" and "-$27" to "-$".
  if (kind === "money") width = Math.max(width, MONEY_MIN_WIDTH);
  if (kind === "date") width = Math.max(width, DATE_MIN_WIDTH[cellFit]);
  // The declared ceiling takes precedence over a kind's preferred floor.
  return Math.min(width, columnDef.maxSize ?? Number.POSITIVE_INFINITY);
}

/**
 * What the columns need at full size, whatever the pane: the figure that
 * decides between full and tight cells (`nextCellFit`).
 */
export function fullTableWidth(
  columns: readonly TableWidthColumn[],
  userSized: ReadonlySet<string>,
  measured: Readonly<Record<string, number>>,
  collapsed: ReadonlySet<string>,
) {
  const { widths } = resolvedTableColumnWidths(
    columns,
    0,
    userSized,
    measured,
    collapsed,
  );
  return Object.values(widths).reduce((total, width) => total + width, 0);
}

export function columnWidthVariables(
  columns: readonly TableWidthColumn[],
  availableWidth = 0,
  userSized?: ReadonlySet<string>,
  measured?: Readonly<Record<string, number>>,
  collapsed?: ReadonlySet<string>,
  cellFit?: CellFit,
): ColumnWidthVariables {
  const { widths, spacer } = resolvedTableColumnWidths(
    columns,
    availableWidth,
    userSized,
    measured,
    collapsed,
    cellFit,
  );
  const variables: ColumnWidthVariables = {};
  for (const column of columns) {
    variables[columnWidthVariable(column.id)] = `${widths[column.id]}px`;
  }
  variables[SPACER_WIDTH_VARIABLE] = `${spacer}px`;
  return variables;
}

/** Only widths used by sticky offsets need to inherit into the row tree. */
export function pinnedColumnWidthVariables(
  start: readonly { id: string }[],
  end: readonly { id: string }[],
  variables: ColumnWidthVariables,
): ColumnWidthVariables {
  const inherited: ColumnWidthVariables = {};
  for (const column of [...start.slice(0, -1), ...end.slice(1)]) {
    const key = columnWidthVariable(column.id);
    inherited[key] = variables[key];
  }
  return inherited;
}

type ColumnDescriptor = {
  id: string;
  role?: EntityColumnRole;
  group?: string;
  pinnedEnd?: boolean;
};

function columnDescriptorsFromDefs<TData extends RowData>(
  columns: MaterializedColumnDef<TData>[],
): ColumnDescriptor[] {
  const result: ColumnDescriptor[] = [];
  const visit = (defs: MaterializedColumnDef<TData>[]) => {
    for (const def of defs) {
      if ("columns" in def && Array.isArray(def.columns)) {
        visit(def.columns);
        continue;
      }
      const accessorKey =
        "accessorKey" in def && def.accessorKey != null
          ? String(def.accessorKey)
          : undefined;
      const id =
        def.id ??
        accessorKey?.replaceAll(".", "_") ??
        (isNonEmptyColumnHeader(def.header) ? def.header : undefined);
      if (id)
        result.push({
          id,
          role: def.meta?.entityColumnRole,
          group: def.meta?.columnGroup,
          pinnedEnd: def.meta?.pinnedEnd,
        });
    }
  };
  visit(columns);
  return [
    ...new Map(
      result.map((descriptor) => [descriptor.id, descriptor]),
    ).values(),
  ];
}

function tailwindWidth(className: string, prefix: "w" | "min-w" | "max-w") {
  const escaped = prefix.replace("-", "\\-");
  const arbitrary = className.match(
    new RegExp(`(?:^|\\s)${escaped}-\\[(\\d+)px\\](?:\\s|$)`),
  )?.[1];
  if (arbitrary) return Number(arbitrary);
  const scale = className.match(
    new RegExp(`(?:^|\\s)${escaped}-(\\d+)(?:\\s|$)`),
  )?.[1];
  return scale ? Number(scale) * 4 : undefined;
}

/** Every plain-date column that declares no width of its own. */
const DATE_COLUMN_WIDTH = columnKindWidth("date", "full").size;
/** Floors that hold "Oct 13 · ’24", or a tight table's "Oct ’24", whole. */
const DATE_MIN_WIDTH = { full: 96, tight: 56 } as const satisfies Record<
  CellFit,
  number
>;
/**
 * The narrowest a money column paints or resizes to: "-$123,456.78" in the
 * xs mono figure plus cell padding. An amount clipped to "$1,2" is wrong, not
 * short, so money never trades digits for width. Content fit samples only a
 * few rows, so this floor (not the fit) is what keeps a six-figure amount
 * further down the page whole.
 */
const MONEY_MIN_WIDTH = columnKindWidth("money", "full").size;

/** Above this, a long header clamps rather than widening its column. */
const HEADER_FIT_MAX = 160;

/**
 * Width for a column that declares none, from what its cells hold, so an
 * undeclared manifest column no longer inherits TanStack's blind 150px.
 * Tuned against the 1440px list sweep: a status pill or Yes/No fits, while
 * free text and relation labels truncate with their full value in a title.
 */
function defaultColumnSize<TData>(meta: CubbyColumnMeta<TData> | undefined) {
  if (meta?.entityColumnRole === "identity") return FULL_FIT_MAX.identity;
  const kind = meta?.valueKind;
  if (kind === "boolean") return 56;
  // Dates and instants hold the day and its compact distance on one line;
  // "Oct 13 · ’24 · 11mo ago" paints about 112px, a typical row about 88px.
  if (kind === "date") return DATE_COLUMN_WIDTH;
  if (kind === "money") return MONEY_MIN_WIDTH;
  if (meta?.numeric || kind === "number") return 72;
  if (kind === "enum") return 104;
  return FULL_FIT_MAX.text;
}

/**
 * The width a one-line header label needs, estimated at ~6px per character
 * plus cell padding and capped; past the cap it truncates. The sort arrow
 * and source icon overlay the header until it is sorted or hovered.
 */
function headerFitWidth(label: string) {
  return Math.min(Math.ceil(label.length * 6) + 8, HEADER_FIT_MAX);
}

function normalizedColumnSize<TData extends RowData>(
  definition: MaterializedColumnDef<TData>,
  className: string,
  rowHeight: number,
) {
  // Symbolic manifest width buckets describe text, while measurements retain
  // their natural width. Explicit numeric definitions and user resizing win.
  const measurement =
    definition.meta?.valueKind === "money" ||
    definition.meta?.widthKind === "money";
  const role = definition.meta?.entityColumnRole;
  if (role === "image") {
    // The cover owns its image chain and preview; the column has no rail. It
    // is as wide as a single-line row is tall, plus the one-pixel structural
    // divider beside the cover.
    const fixed = definition.size ?? rowHeight + 1;
    return { size: fixed, minSize: fixed, maxSize: fixed };
  }
  const declared =
    definition.size ??
    (measurement ? undefined : tailwindWidth(className, "w"));
  // Cell controls (explanation, relation workbench) overlay the active
  // row's cell and reserve no width.
  const size =
    declared !== undefined
      ? declared
      : Math.max(
          defaultColumnSize(definition.meta),
          isNonEmptyColumnHeader(definition.header)
            ? headerFitWidth(definition.meta?.shortHeader ?? definition.header)
            : 0,
        );
  const minSize =
    definition.minSize ??
    tailwindWidth(className, "min-w") ??
    (measurement ? MONEY_MIN_WIDTH : Math.min(size, MIN_COLUMN_WIDTH));
  // At least the identity fit, so a narrow default (an 88px date)
  // never clips the one-line form it paints outside a desktop row; each
  // kind's fit cap still bounds what measurement may claim.
  const maxSize =
    definition.maxSize ??
    tailwindWidth(className, "max-w") ??
    Math.max(size * 2, minSize, FULL_FIT_MAX.identity);
  return { size, minSize, maxSize };
}

/**
 * Imports the old Tailwind width vocabulary once at the deep-module boundary.
 * v9 numeric sizes then own rendering, sticky offsets, and resizing.
 */
function normalizeColumnDefinitions<TData extends RowData>(
  columns: MaterializedColumnDef<TData>[],
  rowHeight: number,
): MaterializedColumnDef<TData>[] {
  return columns.map((definition) => {
    if ("columns" in definition && Array.isArray(definition.columns)) {
      return {
        ...definition,
        columns: normalizeColumnDefinitions(definition.columns, rowHeight),
      };
    }
    const className = definition.meta?.className ?? "";
    const role = definition.meta?.entityColumnRole;
    const normalized = {
      ...definition,
      ...normalizedColumnSize(definition, className, rowHeight),
    };
    if (isLockedRole(role)) {
      Object.assign(normalized, {
        enablePinning: false,
        enableHiding: false,
      });
    }
    // Image is a structural identity strip, not a data column. Keep it exactly
    // as wide as its declared thumbnail cell so a stray resize cannot leave an
    // empty gutter between the dedicated image and the record name.
    if (role === "image") {
      Object.assign(normalized, { enableResizing: false });
    }
    return normalized;
  });
}

/** The in-session-only column layout every Cubby table seeds `initialState` from. */
export interface CubbyDefaultTableLayout {
  columnOrder: ColumnOrderState;
  columnPinning: ColumnPinningState;
  columnVisibility: ColumnVisibilityState;
  columnSizing: ColumnSizingState;
}

function computeDefaultLayout(
  descriptors: readonly ColumnDescriptor[],
  initialColumnVisibility: ColumnVisibilityState,
  priority?: readonly string[],
): CubbyDefaultTableLayout {
  const idsForRole = (role: EntityColumnRole) =>
    descriptors
      .filter((descriptor) => descriptor.role === role)
      .map((descriptor) => descriptor.id);
  const lockedStart = LOCKED_START_COLUMN_ROLES.flatMap(idsForRole);
  const lockedEnd = LOCKED_END_COLUMN_ROLES.flatMap(idsForRole);
  // The record's name stays on screen however far the facts scroll. It is an
  // ordinary pin: a person can unpin it, unlike the locked structural columns.
  const pinnedIdentity = idsForRole("identity").slice(0, 1);
  const lockedIds = new Set([...lockedStart, ...lockedEnd]);
  const columnIds = descriptors.map(({ id }) => id);
  const rest = columnIds.filter((id) => !lockedIds.has(id));
  const qualityIndex = rest.indexOf("dataQuality");
  if (priority) {
    const rank = (id: string) => {
      if (descriptors.find((entry) => entry.id === id)?.role === "identity")
        return -1;
      const index = priority.indexOf(id);
      return index >= 0 ? index : id === "dataQuality" ? 10000 : 1000;
    };
    rest.sort((a, b) => rank(a) - rank(b));
  } else if (qualityIndex >= 0) {
    rest.splice(qualityIndex, 1);
    const [identityID] = pinnedIdentity;
    rest.splice(
      identityID ? Math.max(0, rest.indexOf(identityID) + 1) : 0,
      0,
      "dataQuality",
    );
  }
  const groups = new Map(descriptors.map(({ id, group }) => [id, group]));
  const columnVisibility: ColumnVisibilityState = {};
  for (const id of columnIds) {
    columnVisibility[id] =
      lockedIds.has(id) || initialColumnVisibility[id] !== false;
  }
  return {
    columnOrder: [
      ...lockedStart,
      ...contiguousOrder(rest, (id) => groups.get(id)),
      ...lockedEnd,
    ],
    columnPinning: {
      start: [...lockedStart, ...pinnedIdentity],
      end: [
        ...descriptors.flatMap(({ id, pinnedEnd }) => (pinnedEnd ? [id] : [])),
        ...lockedEnd,
      ],
    },
    columnVisibility,
    // Nothing here is persisted anymore; a resize simply becomes TanStack's own
    // uncontrolled `columnSizing` state after mount, seeded by each column's
    // `size`/`minSize`/`maxSize` (set above), not by an explicit map.
    columnSizing: {},
  };
}

interface UseTableColumnLayoutResult<TData extends RowData> {
  /** Definitions normalized to v9 numeric sizing at the platform boundary. */
  columns: MaterializedColumnDef<TData>[];
  /** Seeds `initialState` and answers "is this table customized right now?". */
  defaultLayout: CubbyDefaultTableLayout;
}

/**
 * Slim, in-session-only column layout: normalizes column definitions and
 * computes the locked-column default order/pinning/visibility every Cubby
 * table seeds `initialState` from. Carries no state of its own — TanStack
 * Table (v9's own `columnOrder`/`columnPinning`/`columnSizing` state) owns
 * everything after mount, and a caller that needs to read or drive visibility
 * live lifts its own `useState` seeded from `defaultLayout.columnVisibility`.
 */
export function useTableColumnLayout<TData extends RowData>({
  columns,
  initialColumnVisibility = {},
  priority,
}: {
  columns: CubbyColumnCollection<TData>;
  initialColumnVisibility?: ColumnVisibilityState;
  priority?: readonly string[];
}): UseTableColumnLayoutResult<TData> {
  const rowHeight = useRowDensity({}).row;
  const normalizedColumns = useMemo(
    () =>
      normalizeColumnDefinitions(materializeCubbyColumns(columns), rowHeight),
    [columns, rowHeight],
  );
  const columnDescriptors = useMemo(
    () => columnDescriptorsFromDefs(normalizedColumns),
    [normalizedColumns],
  );
  const definitionKey = JSON.stringify(columnDescriptors);
  const visibilityKey = JSON.stringify(initialColumnVisibility);
  const priorityKey = JSON.stringify(priority);
  // Fresh column-def arrays are common; their stable signatures are the
  // intended inputs, not their referential identities.
  const defaultLayout = useMemo(
    () =>
      computeDefaultLayout(
        columnDescriptors,
        initialColumnVisibility,
        priority,
      ),
    // oxlint-disable-next-line react/exhaustive-deps -- signatures stand in for fresh values
    [definitionKey, visibilityKey, priorityKey],
  );
  return { columns: normalizedColumns, defaultLayout };
}

/**
 * Reveals contextual columns once when a table enters a new worklist. The
 * reveal runs against whatever visibility state is current, so a previously
 * hidden column is visible on arrival; subsequent user toggles remain
 * authoritative until a different context is activated.
 */
export function useRevealTableColumnsOnce(
  setColumnVisibility: Dispatch<SetStateAction<ColumnVisibilityState>>,
  reveal?: { key: string; visibility: ColumnVisibilityState },
) {
  const revealedKeyRef = useRef<string | undefined>(undefined);

  useEffect(() => {
    if (!reveal) {
      revealedKeyRef.current = undefined;
      return;
    }
    if (revealedKeyRef.current === reveal.key) return;
    revealedKeyRef.current = reveal.key;
    setColumnVisibility((current) => ({ ...current, ...reveal.visibility }));
  }, [reveal, setColumnVisibility]);
}

/** Whether the table's current in-session layout differs from its computed default. */
function isTableLayoutCustomized(
  current: CubbyDefaultTableLayout,
  defaults: CubbyDefaultTableLayout | undefined,
): boolean {
  if (!defaults) return false;
  if (Object.keys(current.columnSizing).length > 0) return true;
  if (
    JSON.stringify(current.columnOrder) !== JSON.stringify(defaults.columnOrder)
  ) {
    return true;
  }
  if (
    JSON.stringify(current.columnPinning) !==
    JSON.stringify(defaults.columnPinning)
  ) {
    return true;
  }
  // Visibility state is sparse (unset id = visible), so a fair comparison
  // reads both sides through the same "unset counts as visible" rule instead
  // of a raw deep-equal, which would flag e.g. `{}` vs `{foo: true}` as
  // different even though they render identically.
  return defaults.columnOrder.some(
    (id) =>
      (current.columnVisibility[id] !== false) !==
      (defaults.columnVisibility[id] !== false),
  );
}

/** Compares the member's choices, not the columns an active grouping hides. */
export function isLiveTableLayoutCustomized<TData extends RowData>(
  table: CubbyTable<TData>,
) {
  const { memberVisibility, defaultLayout } = table.options.meta ?? {};
  return isTableLayoutCustomized(
    {
      ...table.state,
      columnVisibility:
        memberVisibility?.current ?? table.state.columnVisibility,
    },
    defaultLayout,
  );
}

/** Columns shown by default that the member has hidden, in display order. */
export function memberHiddenColumns<TData extends RowData>(
  table: CubbyTable<TData>,
) {
  const { memberVisibility, defaultLayout } = table.options.meta ?? {};
  return table
    .getAllLeafColumns()
    .filter(
      (column) =>
        !isLockedColumn(column) &&
        memberVisibility?.current[column.id] === false &&
        defaultLayout?.columnVisibility[column.id] !== false,
    );
}
