import type { Entity } from "@cubby/schemas/entity";
import { BugIcon } from "@phosphor-icons/react/dist/csr/Bug";
import { CaretRightIcon } from "@phosphor-icons/react/dist/csr/CaretRight";
import { useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import type { RowData } from "@tanstack/react-table";
import {
  defaultRangeExtractor,
  type Range,
  useWindowVirtualizer,
} from "@tanstack/react-virtual";
import { cn } from "cn";
import {
  type CSSProperties,
  Fragment,
  type ReactNode,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";

import { entities, isBrowserRoutedEntity } from "~/entity/entities";
import { ProposalCount } from "~/entity/suggestions/proposal-counts";
import { useDebug } from "~/ui/hooks/use-debug";
import { useHydrated } from "~/ui/hooks/use-hydrated";
import {
  type LongPressHandlers,
  useLongPress,
} from "~/ui/hooks/use-long-press";
import { Button } from "~/ui/primitives/button";
import { Checkbox } from "~/ui/primitives/checkbox";
import { Spinner } from "~/ui/primitives/spinner";
import { DenseCellContext } from "~/ui/values/stacked-value";

import { DebugDialog } from "../../ui/data-table/debug-dialog";
import { groupRecordIdentity } from "../../ui/data-table/group-record-identity";
import {
  FIRST_PAINT_HEIGHT,
  stickyHeaderIndex,
  useScrollRestore,
} from "../../ui/data-table/hooks/use-table-virtualizer";
import { SectionHeader } from "../../ui/data-table/section-header";
import type {
  CubbyRow as Row,
  CubbyTable as ITable,
} from "../../ui/data-table/table-features";
import type { GroupConfig } from "../../ui/data-table/use-grouped-list";
import { useGroupedList } from "../../ui/data-table/use-grouped-list";
import { TreeStatusRow } from "../../ui/tree/tree-status-row";
import type { InfiniteScrollControls } from "../hooks/use-infinite-table-list";
import {
  serverTreeBatchOf,
  serverTreeStatusOf,
} from "../hooks/use-server-tree-children";
import { batchSummary } from "./batch-row";
import { TableEmptyState } from "./entity-empty-states";
import { useInfiniteScrollSentinel } from "./use-infinite-scroll-sentinel";
import {
  estimateMobileRowHeight,
  type MobileListRowModel,
  useMobileListModel,
} from "./use-mobile-list-model";

// A tree's child rows follow their parent without taking a section place.
const isNestedModel = (model: { row: { depth: number } }) =>
  model.row.depth > 0;
const modelIdentity = (model: { row: { id: string; original: unknown } }) =>
  groupRecordIdentity(model.row);

const FIRST_PAINT_WINDOW = { width: 0, height: FIRST_PAINT_HEIGHT };
// A count, not a pixel budget — and rows got ~2.5x taller, each carrying
// several edit-triggers. 8 would now hold far more (and heavier) DOM than it
// did; 4 still covers ~600px on the dense lists.
const OVERSCAN = 4;

interface CardItem {
  index: number;
  /** Offset from the list's top, plus the layout's `scrollMargin`. */
  start: number;
}

/** Where the cards sit: the window virtualizer's range, or the first paint's. */
interface CardLayout {
  items: readonly CardItem[];
  totalSize: number;
  /** The first card in range, for the pinned section header. */
  startIndex: number | null;
  scrollMargin: number;
  /** Measures a mounted card; the first paint measures nothing. */
  measureElement?: (element: Element | null) => void;
}

/**
 * The cards an unmeasured `FIRST_PAINT_HEIGHT` window at the top shows, from
 * size estimates, with the virtualizer's range rules. The server and the
 * hydrating render emit these before the window virtualizer starts.
 */
function firstPaintLayout(
  count: number,
  estimateSize: (index: number) => number,
  rangeExtractor: (range: Range) => number[],
): CardLayout {
  const starts: number[] = [];
  let totalSize = 0;
  // The first card reaching the window's bottom edge, else the last card.
  let endIndex = -1;
  for (let index = 0; index < count; index++) {
    starts.push(totalSize);
    totalSize += estimateSize(index);
    if (endIndex < 0 && totalSize >= FIRST_PAINT_HEIGHT) endIndex = index;
  }
  if (endIndex < 0) endIndex = count - 1;
  const indexes =
    count > 0
      ? rangeExtractor({ startIndex: 0, endIndex, overscan: OVERSCAN, count })
      : [];
  return {
    items: indexes.map((index) => ({ index, start: starts[index] ?? 0 })),
    totalSize,
    startIndex: 0,
    scrollMargin: 0,
  };
}

// Absolutely-positioned virtualizer row wrapper — virtualizer mechanics
// (measureElement ref + data-index + translateY), shared by all 3 render sites.
function VirtualRow({
  vi,
  layout,
  children,
  role,
  sticky = false,
}: {
  vi: CardItem;
  layout: CardLayout;
  children: ReactNode;
  role?: "listitem" | "presentation";
  /** The section header pinned under the app chrome while its rows scroll. */
  sticky?: boolean;
}) {
  return (
    <li
      ref={layout.measureElement}
      data-index={vi.index}
      role={role}
      style={
        sticky
          ? {
              position: "sticky",
              top: "var(--app-chrome-top, 0px)",
              zIndex: 1,
              width: "100%",
            }
          : {
              position: "absolute",
              top: 0,
              left: 0,
              width: "100%",
              transform: `translateY(${vi.start - layout.scrollMargin}px)`,
            }
      }
    >
      {children}
    </li>
  );
}

// Keeps an inline edit trigger at the 44px phone floor without growing the
// compact desktop control's own box — same convention the row shell used.
const TOUCH_TRIGGER_CLASS = cn(
  "[&_[data-cell-edit-trigger]]:min-h-11",
  "[&_[data-cell-edit-trigger]:has(>svg:only-child)]:min-w-11",
  "[&_[data-cell-edit-trigger]:has(>svg:only-child)]:justify-center",
);

/** Whether a click landed on a nested interactive control rather than open row space. */
function isInteractiveTarget(
  target: EventTarget | null,
  row: HTMLElement,
): boolean {
  if (!(target instanceof Element) || !row.contains(target)) return true;
  const control = target.closest(
    "a,button,input,select,textarea,[role=checkbox],[role=switch],[role=button],[role=link]",
  );
  // The row itself has role=button; only a nested control owns this gesture.
  // Base UI checkboxes are spans, and icon targets can be SVG elements.
  return control !== null && control !== row;
}

interface SubtitlePart {
  id: string;
  value: ReactNode;
  interactive?: boolean;
}

/**
 * Subtitle-slot value first, then every meta-slot value in priority order —
 * the canvas has one truncated identity line, not a stacked spec grid.
 */
/**
 * The trailing column holds one value; further trailing-slot values would stack
 * the row taller than its one-line projection, so they lead the subtitle line.
 */
const TRAILING_STACK_LIMIT = 1;

function buildSubtitleParts<TItem extends RowData>(
  model: MobileListRowModel<TItem>,
): SubtitlePart[] {
  return [
    // Trailing values were ranked above meta, and this line truncates from its
    // tail, so they lead rather than clip first.
    ...model.rightValues.slice(TRAILING_STACK_LIMIT).map((value, index) => ({
      id: `trailing-overflow-${index}`,
      value,
      interactive:
        model.rightValueInteractive[index + TRAILING_STACK_LIMIT] ?? false,
    })),
    ...(model.subtitle !== undefined
      ? [{ id: "subtitle", value: model.subtitle }]
      : []),
    ...model.metaValues.map(({ id, value, interactive }) => ({
      id,
      value,
      interactive,
    })),
  ];
}

interface TrailingValueEntry {
  key: string;
  value: ReactNode;
  interactive: boolean;
  isPrimary: boolean;
}

/**
 * Pairs each trailing value with a row-scoped key instead of its array index,
 * since `rightValues`/`rightValueInteractive` carry no column id of their own.
 * Precomputing the key here (rather than inline in the render map) keeps the
 * render map's own callback free of an `index` parameter for the key to
 * reference.
 */
function trailingValueEntries<TItem extends RowData>(
  model: MobileListRowModel<TItem>,
): TrailingValueEntry[] {
  return model.rightValues
    .slice(0, TRAILING_STACK_LIMIT)
    .map((value, index) => ({
      key: `${model.row.id}:trailing:${index}`,
      value,
      interactive: model.rightValueInteractive[index] ?? false,
      isPrimary: index === 0,
    }));
}

function buildGridTemplateColumns({
  selectionMode,
  showThumb,
  hasRowActions,
}: {
  selectionMode: boolean;
  showThumb: boolean;
  hasRowActions: boolean;
}): string {
  return [
    selectionMode || showThumb ? "2.75rem" : null,
    "minmax(0,1fr)",
    "minmax(0,auto)",
    hasRowActions ? "auto" : null,
  ]
    .filter(Boolean)
    .join(" ");
}

function buildRowClassName({
  depth,
  isLink,
  activeClick,
  isSelectable,
  selectionMode,
}: {
  depth: number;
  isLink: boolean;
  activeClick: (() => void) | undefined;
  isSelectable: boolean;
  selectionMode: boolean;
}): string {
  return cn(
    "grid min-h-16 items-center gap-3 border-b border-border px-3 py-2 text-foreground",
    depth > 0 && "bg-muted/20 pl-4",
    (isLink || activeClick) &&
      "cursor-pointer transition-colors duration-150 active:bg-muted/50",
    (isSelectable || selectionMode) &&
      "select-none [-webkit-touch-callout:none]",
  );
}

/** Selection checkbox (selection mode) or a real thumbnail. */
function RowLeading<TItem extends RowData>({
  selectionMode,
  showThumb,
  thumb,
  row,
}: {
  selectionMode: boolean;
  showThumb: boolean;
  thumb: ReactNode;
  row: Row<TItem>;
}) {
  if (selectionMode) {
    return (
      <span
        className="flex size-11 shrink-0 items-center justify-center"
        onClickCapture={(event) => event.stopPropagation()}
      >
        <Checkbox
          checked={row.getIsSelected()}
          onCheckedChange={(checked) => row.toggleSelected(!!checked)}
          aria-label="Select item"
        />
      </span>
    );
  }
  if (showThumb) {
    return (
      <span className="flex size-11 shrink-0 items-center justify-center overflow-hidden rounded-md bg-muted">
        {thumb}
      </span>
    );
  }
  return null;
}

/** The subtitle-slot + meta-slot values, joined into one ` · `-separated line. */
function RowSubtitle({ parts }: { parts: SubtitlePart[] }) {
  if (parts.length === 0) return null;
  return (
    // One line that truncates as a whole: the leading parts keep their full
    // text and only the tail is clipped — truncating each part separately
    // turns "supplies · Example Tools" into "supp · Exa".
    <span className="block truncate text-xs/4 text-muted-foreground">
      {parts.map((part, index) => (
        <Fragment key={part.id}>
          {index > 0 && <span aria-hidden="true">{" · "}</span>}
          <span
            className={cn(
              part.interactive &&
                cn(
                  "relative z-[1] -my-1 inline-flex min-h-11 items-center align-middle",
                  TOUCH_TRIGGER_CLASS,
                ),
            )}
          >
            {/* Dense: a record pill holds one line instead of wrapping the row. */}
            <DenseCellContext.Provider value={{ linksTo: null }}>
              {part.value}
            </DenseCellContext.Provider>
          </span>
        </Fragment>
      ))}
    </span>
  );
}

/** The row's one trailing value, contained in its column. */
function RowTrailingValues({ entries }: { entries: TrailingValueEntry[] }) {
  if (entries.length === 0) return null;
  return (
    <span className="flex max-w-28 min-w-0 shrink flex-col items-end gap-1 overflow-hidden text-right">
      {entries.map(({ key, value, interactive, isPrimary }) => (
        <span
          key={key}
          className={cn(
            "max-w-full overflow-hidden",
            isPrimary
              ? "text-sm text-foreground tabular-nums"
              : "text-xs text-muted-foreground",
            interactive &&
              cn(
                "relative z-[1] -my-1 flex min-h-11 max-w-full min-w-0 items-center justify-end [&_[data-entity-pill]]:max-w-full",
                TOUCH_TRIGGER_CLASS,
              ),
          )}
        >
          {/* Dense so a record pill truncates inside the column instead of
              overflowing its start edge. */}
          <DenseCellContext.Provider value={{ linksTo: null }}>
            {value}
          </DenseCellContext.Provider>
        </span>
      ))}
    </span>
  );
}

function RowContent<TItem extends RowData>({
  selectionMode,
  showThumb,
  thumb,
  row,
  title,
  href,
  detailsState,
  longPress,
  subtitleParts,
  trailingEntries,
  rowActions,
  children,
}: {
  selectionMode: boolean;
  showThumb: boolean;
  thumb: ReactNode;
  row: Row<TItem>;
  title: ReactNode;
  /** The canonical route: the title becomes a link stretched over the row. */
  href?: string;
  detailsState?: MobileListRowModel<TItem>["detailsState"];
  longPress: LongPressHandlers;
  subtitleParts: SubtitlePart[];
  trailingEntries: TrailingValueEntry[];
  rowActions?: ReactNode;
  children?: ReactNode;
}) {
  // One line: the full name is a tap away, and vertical space is what a phone
  // list is short of.
  const titleClass = "block truncate text-sm/5";
  return (
    <>
      <RowLeading
        selectionMode={selectionMode}
        showThumb={showThumb}
        thumb={thumb}
        row={row}
      />
      <span className="flex min-w-0 flex-col">
        {href ? (
          // Stretched link: the `<a>` is the title alone (so its accessible
          // name is the record's name) and its ::after covers the row, which
          // keeps the whole 64px row tappable without nesting the row's own
          // buttons and pickers inside an <a>. Those sit above it at z-[1].
          <Link
            to={href}
            state={detailsState}
            className={cn(
              titleClass,
              "text-foreground after:absolute after:inset-0 after:content-['']",
            )}
            onClick={(event) => {
              if (longPress.consumeClick()) event.preventDefault();
            }}
          >
            {title}
          </Link>
        ) : (
          <span
            className={
              typeof title === "string" ? titleClass : "block min-w-0 text-sm/5"
            }
          >
            {title}
          </span>
        )}
        <RowSubtitle parts={subtitleParts} />
        <ProposalCount record={row.original} />
      </span>
      <RowTrailingValues entries={trailingEntries} />
      {rowActions && (
        <span className="relative z-[1] -my-1 flex min-h-11 min-w-11 items-center justify-center [&_[data-slot=button]]:size-11 [&_button]:size-11">
          {rowActions}
        </span>
      )}
      {children && (
        <span className="relative z-[1] col-span-full">{children}</span>
      )}
    </>
  );
}

interface RowShellProps {
  className: string;
  style: CSSProperties;
  longPress: LongPressHandlers;
  canEnterSelection: boolean;
  children: ReactNode;
}

/**
 * The row shell for a canonical route: a positioned `<div>` the title's
 * stretched link covers (see `RowContent`). Long-press still arms selection
 * from anywhere on the row.
 */
function RowLink({
  className,
  style,
  longPress,
  canEnterSelection,
  children,
}: RowShellProps) {
  return (
    <div
      className={cn(className, "relative")}
      style={style}
      onTouchStart={() => longPress.start()}
      onTouchEnd={longPress.cancel}
      onTouchMove={longPress.cancel}
      onContextMenu={
        canEnterSelection ? (event) => event.preventDefault() : undefined
      }
    >
      {children}
    </div>
  );
}

/**
 * The `<div>` variant of the row shell — selection mode, or no canonical
 * route. `activeClick` (toggle-select, or the row-click fallback) is also
 * what makes the row keyboard-operable: without it the row has no click
 * behavior to guard, so it stays a plain, non-interactive `<div>`.
 */
function RowInteractiveDiv({
  activeClick,
  className,
  style,
  longPress,
  canEnterSelection,
  children,
}: RowShellProps & { activeClick: (() => void) | undefined }) {
  return (
    // A real <button> can't hold this: selection mode nests a Checkbox, and
    // the row can carry its own `…` actions button plus a debug trigger —
    // interactive content can't nest inside a <button>. role/tabIndex/onClick/
    // onKeyDown all key off the same `activeClick` guard, so the element is
    // only ever interactive when a role is present; oxlint's static check
    // can't see through that conditional.
    // oxlint-disable-next-line jsx-a11y/no-static-element-interactions
    <div
      className={className}
      style={style}
      role={activeClick ? "button" : undefined}
      tabIndex={activeClick ? 0 : undefined}
      onTouchStart={() => longPress.start()}
      onTouchEnd={longPress.cancel}
      onTouchMove={longPress.cancel}
      onContextMenu={
        canEnterSelection ? (event) => event.preventDefault() : undefined
      }
      onClick={
        activeClick
          ? (event) => {
              if (longPress.consumeClick()) return;
              if (isInteractiveTarget(event.target, event.currentTarget))
                return;
              activeClick();
            }
          : undefined
      }
      onKeyDown={
        activeClick
          ? (event) => {
              if (event.key !== "Enter" && event.key !== " ") return;
              // A nested control (edit trigger, checkbox, debug button)
              // handles its own activation; don't double-fire the row's.
              if (isInteractiveTarget(event.target, event.currentTarget))
                return;
              event.preventDefault();
              activeClick();
            }
          : undefined
      }
    >
      {children}
    </div>
  );
}

/**
 * One phone-list row: `<a>` (or a `<div>` in selection mode / when the caller
 * has no canonical route), 64px min-height, `44px minmax(0,1fr) auto` grid.
 * Subtitle collapses the subtitle-slot and every meta-slot value into a
 * single ` · `-joined truncated line — no more stacked label/value spec rows.
 */
function PhoneListRow<TItem extends RowData>({
  model,
  isSelectable,
  selectionMode,
  onEnterSelection,
  onRowClick,
  rowActions,
  children,
}: {
  model: MobileListRowModel<TItem>;
  isSelectable: boolean;
  selectionMode: boolean;
  onEnterSelection: () => void;
  onRowClick?: (row: Row<TItem>) => void;
  rowActions?: ReactNode;
  children?: ReactNode;
}) {
  const row = model.row;
  const canEnterSelection = isSelectable && !selectionMode;
  const longPress = useLongPress(
    canEnterSelection ? onEnterSelection : undefined,
  );

  const thumb = model.imageSlot;
  const showThumb = Boolean(thumb);
  const subtitleParts = buildSubtitleParts(model);
  const trailingEntries = trailingValueEntries(model);

  const toggleSelected = () => row.toggleSelected(!row.getIsSelected());
  const fallbackClick =
    !selectionMode && !model.detailsHref && onRowClick
      ? () => onRowClick(row)
      : undefined;
  const activeClick = selectionMode ? toggleSelected : fallbackClick;
  const isLink = !selectionMode && Boolean(model.detailsHref);

  const className = buildRowClassName({
    depth: row.depth,
    isLink,
    activeClick,
    isSelectable,
    selectionMode,
  });
  const style: CSSProperties = {
    gridTemplateColumns: buildGridTemplateColumns({
      selectionMode,
      showThumb,
      hasRowActions: Boolean(rowActions),
    }),
  };

  const content = (
    <RowContent
      selectionMode={selectionMode}
      showThumb={showThumb}
      thumb={thumb}
      row={row}
      title={model.title}
      href={isLink ? model.detailsHref : undefined}
      detailsState={model.detailsState}
      longPress={longPress}
      subtitleParts={subtitleParts}
      trailingEntries={trailingEntries}
      rowActions={rowActions}
    >
      {children}
    </RowContent>
  );

  if (isLink && model.detailsHref) {
    return (
      <RowLink
        className={className}
        style={style}
        longPress={longPress}
        canEnterSelection={canEnterSelection}
      >
        {content}
      </RowLink>
    );
  }

  return (
    <RowInteractiveDiv
      activeClick={activeClick}
      className={className}
      style={style}
      longPress={longPress}
      canEnterSelection={canEnterSelection}
    >
      {content}
    </RowInteractiveDiv>
  );
}

/** The row's `…` actions slot: the expand/collapse tree toggle plus any caller actions. */
function resolveRowActions<TItem extends RowData>(
  row: Row<TItem>,
  model: MobileListRowModel<TItem>,
): ReactNode {
  const treeToggle = row.getCanExpand() ? (
    <Button
      type="button"
      variant="ghost"
      size="icon-sm"
      aria-expanded={row.getIsExpanded()}
      aria-label={row.getIsExpanded() ? "Collapse" : "Expand"}
      onClick={(event) => {
        event.stopPropagation();
        row.getToggleExpandedHandler()();
      }}
    >
      <CaretRightIcon
        className={cn(
          "size-4 transition-transform",
          row.getIsExpanded() && "rotate-90",
        )}
      />
    </Button>
  ) : null;
  if (!treeToggle && !model.actionsContent) return undefined;
  return (
    <div className="flex items-center gap-1">
      {treeToggle}
      {model.actionsContent}
    </div>
  );
}

/** Debug footer rendered into the row's children slot only in debug mode. */
function resolveDebugContent<TItem extends RowData>(
  isDebugEnabled: boolean,
  row: Row<TItem>,
): ReactNode {
  if (!isDebugEnabled) return undefined;
  return (
    <div className="flex items-center gap-1">
      <DebugDialog
        data={row.original}
        title={`Debug Data - Row ${row.id}`}
        trigger={
          <Button variant="ghost" size="icon-sm" className="size-11">
            <BugIcon className="size-3" />
            <span className="sr-only">Debug row data</span>
          </Button>
        }
      />
    </div>
  );
}

function resolveListAriaLabel(entity: Entity | undefined): string {
  if (entity && isBrowserRoutedEntity(entity)) {
    return `${entities[entity].pluralLabel} list`;
  }
  return "Records list";
}

/** The infinite-scroll sentinel still prefetches; the button is the explicit trigger. */
function InfiniteScrollFooter({
  infiniteScroll,
  sentinelRef,
}: {
  infiniteScroll: InfiniteScrollControls;
  sentinelRef: ReturnType<typeof useInfiniteScrollSentinel>;
}) {
  const isFetchingNextPage = infiniteScroll.isFetchingNextPage ?? false;
  return (
    <>
      <div ref={sentinelRef} className="h-1" />
      {infiniteScroll.hasNextPage && (
        <div className="m-3">
          <Button
            type="button"
            variant="outline"
            className="h-11 w-full"
            disabled={isFetchingNextPage}
            onClick={() => infiniteScroll.fetchNextPage()}
          >
            {isFetchingNextPage && (
              <Spinner
                size="sm"
                className="text-muted-foreground"
                aria-hidden="true"
              />
            )}
            Show 50 more
          </Button>
        </div>
      )}
    </>
  );
}

function MobileCardEmptyState<TItem extends RowData>({
  emptyState,
  entity,
  table,
}: {
  emptyState?: ReactNode;
  entity?: Entity;
  table: ITable<TItem>;
}) {
  if (emptyState) {
    return (
      <div className="px-2 py-6 text-center text-sm text-muted-foreground">
        {emptyState}
      </div>
    );
  }
  return <TableEmptyState entity={entity} table={table} />;
}

interface MobileCardViewProps<TItem extends RowData> {
  table: ITable<TItem>;
  onRowClick?: (row: Row<TItem>) => void;
  /** Entity type for navigation - when provided, cards show a view button */
  entity?: Entity;
  getDetailsHref?: (item: TItem) => string | undefined;
  disableDetailsHref?: boolean;
  renderRowFooter?: (item: TItem) => ReactNode;
  /** Infinite scroll controls — when provided, auto-loads more at bottom */
  infiniteScroll?: InfiniteScrollControls;
  /** The active Group by choice and its server sections. */
  groupConfig?: GroupConfig;
  isTransitioning?: boolean;
  /** External cell-render state snapshot; see useTableConfig. */
  rowContentVersion?: unknown;
  emptyState?: ReactNode;
}

export function MobileCardView<TItem extends RowData>({
  table,
  onRowClick,
  entity,
  getDetailsHref,
  disableDetailsHref,
  renderRowFooter,
  infiniteScroll,
  groupConfig,
  isTransitioning = false,
  rowContentVersion,
  emptyState,
}: MobileCardViewProps<TItem>) {
  const queryClient = useQueryClient();
  const { isDebugEnabled } = useDebug();
  const mobileRows = useMobileListModel({
    table,
    entity,
    getDetailsHref,
    disableDetailsHref,
    rowContentVersion,
  });

  // Group the live mobile models themselves. `useTable` keeps its table
  // instance stable while replacing the row model as infinite pages arrive,
  // so deriving from `table` would leave grouped mobile lists on stale data.
  const groupedItems = useGroupedList(
    mobileRows,
    groupConfig,
    modelIdentity,
    isNestedModel,
  );
  const headerIndexes = useMemo(
    () =>
      groupedItems?.flatMap((item, index) =>
        item.kind === "header" ? [index] : [],
      ) ?? [],
    [groupedItems],
  );
  const rangeExtractor = useCallback(
    (range: Range) => {
      const sticky = stickyHeaderIndex(headerIndexes, range.startIndex);
      const indexes = defaultRangeExtractor(range);
      return sticky === null || indexes.includes(sticky)
        ? indexes
        : [sticky, ...indexes];
    },
    [headerIndexes],
  );

  const itemCount = groupedItems ? groupedItems.length : mobileRows.length;
  // Estimated per row, not as one constant: rows now range from ~55px (no spec
  // values) to ~152px (a fully-populated expense), and a flat guess that far
  // off makes getTotalSize() lurch as measurements land during a fast scroll.
  const estimateSize = useCallback(
    (index: number) => {
      if (groupedItems) {
        const item = groupedItems[index];
        if (!item) return 56;
        if (item.kind === "header") return 44;
        return estimateMobileRowHeight(item.item) + (renderRowFooter ? 52 : 0);
      }
      return (
        estimateMobileRowHeight(mobileRows[index]) + (renderRowFooter ? 52 : 0)
      );
    },
    [groupedItems, mobileRows, renderRowFooter],
  );

  // Ref for scrollMargin offset calculation
  const listRef = useRef<HTMLDivElement>(null);

  const getItemKey = useCallback(
    (index: number) => {
      if (groupedItems) {
        const item = groupedItems[index];
        if (!item) return `missing:${index}`;
        return item.kind === "header"
          ? `group:${item.section.key}`
          : `row:${JSON.stringify([item.groupKey, item.item.row.id])}`;
      }
      return `row:${mobileRows[index]?.row.id ?? index}`;
    },
    [groupedItems, mobileRows],
  );

  // Window virtualizer — scrolls against the window, not a container.
  // Attaching writes its offset to the window, and until hydration this list
  // also renders, hidden, beside the desktop pane. So it starts only once
  // hydrated (the table keeps this list past hydration on phones alone); before
  // that the server and the hydrating render lay the first cards out from
  // estimates, and the offset the browser restored meanwhile is reapplied.
  const hydrated = useHydrated();
  const [hydratingOffset] = useState(() =>
    hydrated ? 0 : (globalThis.window?.scrollY ?? 0),
  );
  const virtualizer = useWindowVirtualizer({
    enabled: hydrated,
    count: itemCount,
    getItemKey,
    estimateSize,
    initialRect: FIRST_PAINT_WINDOW,
    overscan: OVERSCAN,
    scrollMargin: listRef.current?.offsetTop ?? 0,
    rangeExtractor,
  });
  useScrollRestore(virtualizer, hydratingOffset, () => globalThis.window);
  const layout: CardLayout = hydrated
    ? {
        items: virtualizer.getVirtualItems(),
        totalSize: virtualizer.getTotalSize(),
        startIndex: virtualizer.range?.startIndex ?? null,
        scrollMargin: virtualizer.options.scrollMargin,
        measureElement: virtualizer.measureElement,
      }
    : firstPaintLayout(itemCount, estimateSize, rangeExtractor);

  const sentinelRef = useInfiniteScrollSentinel(infiniteScroll, "200px");

  const hasRowSelection = table.options.enableRowSelection !== false;
  const hasSelectColumn = table
    .getAllColumns()
    .some((col) => col.id === "select");
  const isSelectable = hasRowSelection && hasSelectColumn;

  // Checkboxes are a 44px gutter on EVERY row for an action most taps never
  // take, so selection is a mode: long-press a row to enter it (the iOS
  // convention), and it ends when the last row is deselected.
  const [selectionArmed, setSelectionArmed] = useState(false);
  const anySelected = table.getSelectedRowModel().rows.length > 0;
  const selectionMode = isSelectable && (selectionArmed || anySelected);
  useEffect(() => {
    if (!anySelected) setSelectionArmed(false);
  }, [anySelected]);

  const stickyIndex =
    layout.startIndex === null
      ? null
      : stickyHeaderIndex(headerIndexes, layout.startIndex);

  const renderVirtualItem = (vi: CardItem) => {
    if (groupedItems) {
      const gItem = groupedItems[vi.index];
      if (!gItem) return null;

      if (gItem.kind === "header") {
        return (
          <VirtualRow
            key={`header-${gItem.section.key}`}
            vi={vi}
            layout={layout}
            role="presentation"
            sticky={vi.index === stickyIndex}
          >
            <SectionHeader
              title={gItem.section.label}
              labelContent={gItem.section.labelContent}
              count={gItem.section.count}
              depth={gItem.section.depth}
              collapsed={gItem.section.collapsed}
              onToggle={gItem.section.onToggle}
              onFilter={gItem.section.onFilter}
              onExclude={gItem.section.onExclude}
              excludeReason={gItem.section.excludeReason}
              actions={gItem.section.actions}
              aside={gItem.section.aside}
              labelledTotals={gItem.section.columnTotals}
            />
          </VirtualRow>
        );
      }

      return renderRowItem(
        vi,
        gItem.item,
        JSON.stringify([gItem.groupKey, gItem.item.row.id]),
      );
    }

    const model = mobileRows[vi.index];
    if (!model) return null;
    return renderRowItem(vi, model);
  };

  const renderRowItem = (
    vi: CardItem,
    model: (typeof mobileRows)[number],
    occurrenceKey = model.row.id,
  ) => {
    const row = model.row;
    const treeStatus = serverTreeStatusOf(row.original);
    if (treeStatus)
      return (
        <VirtualRow
          key={occurrenceKey}
          vi={vi}
          layout={layout}
          role="presentation"
        >
          <div className="border-b border-border bg-muted/20 px-4 py-1">
            <TreeStatusRow status={treeStatus} />
          </div>
        </VirtualRow>
      );
    const batch = entity ? serverTreeBatchOf(row.original) : undefined;
    if (batch && entity) {
      const summary = batchSummary(queryClient, entity, batch);
      return (
        <VirtualRow
          key={occurrenceKey}
          vi={vi}
          layout={layout}
          role="presentation"
        >
          <button
            type="button"
            aria-expanded={row.getIsExpanded()}
            onClick={row.getToggleExpandedHandler()}
            className="flex min-h-11 w-full min-w-0 items-center gap-2 border-b border-border px-4 text-left text-sm"
            style={{ paddingLeft: `${1 + row.depth * 1.25}rem` }}
          >
            <span className="min-w-0 truncate">
              <span className="font-medium">{summary.title}</span>
              {summary.words ? (
                <span className="text-muted-foreground">
                  {" "}
                  · {summary.words}
                </span>
              ) : null}
            </span>
          </button>
        </VirtualRow>
      );
    }
    const card = (
      <PhoneListRow
        model={model}
        isSelectable={isSelectable}
        selectionMode={selectionMode}
        onEnterSelection={() => {
          setSelectionArmed(true);
          row.toggleSelected(true);
        }}
        onRowClick={onRowClick}
        rowActions={resolveRowActions(row, model)}
      >
        {renderRowFooter?.(row.original)}
        {resolveDebugContent(isDebugEnabled, row)}
      </PhoneListRow>
    );

    return (
      <VirtualRow key={occurrenceKey} vi={vi} layout={layout}>
        {card}
      </VirtualRow>
    );
  };

  return (
    <ul
      className="block overflow-x-clip lg:hidden"
      aria-label={resolveListAriaLabel(entity)}
      aria-busy={isTransitioning}
      inert={isTransitioning ? true : undefined}
    >
      {itemCount > 0 ? (
        <div ref={listRef}>
          <div
            style={{
              height: `${layout.totalSize}px`,
              width: "100%",
              position: "relative",
            }}
          >
            {layout.items.map(renderVirtualItem)}
          </div>

          {infiniteScroll && (
            <InfiniteScrollFooter
              infiniteScroll={infiniteScroll}
              sentinelRef={sentinelRef}
            />
          )}
        </div>
      ) : (
        <MobileCardEmptyState
          emptyState={emptyState}
          entity={entity}
          table={table}
        />
      )}
    </ul>
  );
}
