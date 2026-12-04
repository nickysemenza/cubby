import type { Entity } from "@cubby/schemas/entity";
import { ArrowUpRightIcon } from "@phosphor-icons/react/dist/csr/ArrowUpRight";
import { Link } from "@tanstack/react-router";
import { cn } from "cn";
import type { ReactNode } from "react";

import { RecordEmoji } from "~/entity/components/record-emoji";
import { ErrorDisplay } from "~/ui/feedback/error-display";
import { Panel } from "~/ui/layout/panel";
import { Image } from "~/ui/media/image";
import { TileOverlay } from "~/ui/media/tile-overlay";
import { Button } from "~/ui/primitives/button";
import { Skeleton } from "~/ui/primitives/skeleton";
import { Spinner } from "~/ui/primitives/spinner";

import { SectionHeader } from "../../ui/data-table/section-header";
import {
  type GroupConfig,
  groupSections,
} from "../../ui/data-table/use-grouped-list";
import type { InfiniteScrollControls } from "../hooks/use-infinite-table-list";
import { useInfiniteScrollSentinel } from "./use-infinite-scroll-sentinel";

/**
 * Card grids adapt to the work surface rather than the viewport: an open
 * desktop inspector simply yields fewer columns. Compact targets about twice
 * the desktop density without making phone targets smaller.
 */
const shelfGridClass = (compact = false, contactSheet = false) =>
  contactSheet
    ? "grid gap-px [grid-template-columns:repeat(auto-fill,32px)]"
    : compact
      ? "grid gap-3 [grid-template-columns:repeat(auto-fill,minmax(min(100%,6rem),1fr))]"
      : "grid gap-3 [grid-template-columns:repeat(auto-fill,minmax(min(14rem,calc((100%_-_0.75rem)/2)),1fr))]";

/** The largest display transform the standard shelf card needs. */
const SHELF_CARD_DISPLAY_WIDTH = 240;

function ShelfIdentityFallback({
  entity,
  compact,
  record,
}: {
  entity: Entity;
  compact: boolean;
  record?: unknown;
}) {
  return (
    <div
      className="relative flex h-full w-full flex-col items-center justify-center gap-3 bg-[var(--brand-paper-alt)] text-foreground"
      aria-hidden
    >
      <RecordEmoji
        entity={entity}
        record={record}
        size={compact ? 20 : 32}
        className={compact ? "size-5 opacity-50" : "size-8 opacity-50"}
      />
    </div>
  );
}

/** A single image-led card: square photo (with graceful fallback) + caption. */
export function ShelfCard({
  to,
  params,
  image,
  media,
  title,
  subtitle,
  entity,
  record,
  extraCount = 0,
  badgeSlot,
  compact = false,
  onInspect,
  onRowHover,
  onRowHoverEnd,
  selected = false,
}: {
  to: string;
  params: Record<string, string>;
  image?: string;
  /** Custom source-aware media; preferred over the single-image fallback. */
  media?: ReactNode;
  title: string;
  subtitle?: ReactNode;
  entity: Entity;
  record?: unknown;
  extraCount?: number;
  /** Small overlay chip in the photo's top-left (e.g. a location-type icon). */
  badgeSlot?: ReactNode;
  compact?: boolean;
  onInspect?: () => void;
  onRowHover?: () => void;
  onRowHoverEnd?: () => void;
  selected?: boolean;
}) {
  return (
    <Panel
      tone="default"
      flush
      data-entity-card
      className={cn(
        "group/shelf-card relative flex min-w-0 flex-col transition-colors duration-150 [content-visibility:auto] hover:bg-muted/50",
        compact
          ? "[contain-intrinsic-size:auto_140px]"
          : "[contain-intrinsic-size:auto_220px]",
        selected && "border-primary ring-2 ring-[var(--brand-signal)]",
      )}
      onMouseEnter={onRowHover}
      onMouseLeave={onRowHoverEnd}
    >
      <Link
        to={to}
        params={params}
        aria-label={title}
        aria-current={selected ? "true" : undefined}
        className="flex min-w-0 flex-1 flex-col focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-ring"
        onClick={(event) => {
          if (
            !onInspect ||
            event.button !== 0 ||
            event.metaKey ||
            event.ctrlKey ||
            event.altKey ||
            event.shiftKey
          )
            return;
          event.preventDefault();
          onInspect();
        }}
      >
        <div className="relative aspect-square w-full overflow-hidden bg-muted/20">
          {media ?? (
            <Image
              src={image ?? ""}
              alt={title}
              displayWidth={compact ? 128 : SHELF_CARD_DISPLAY_WIDTH}
              className="absolute inset-0 h-full w-full"
              fallback={
                <ShelfIdentityFallback
                  entity={entity}
                  compact={compact}
                  record={record}
                />
              }
            />
          )}
          {badgeSlot != null && (
            <div className="absolute top-1 left-1 rounded bg-black/60 p-1 text-white">
              {badgeSlot}
            </div>
          )}
          <TileOverlay count={extraCount} />
        </div>
        <div className="min-w-0 px-3 pt-3 pb-2">
          <div
            className={cn(
              "line-clamp-2 leading-tight font-medium",
              compact ? "text-xs" : "text-sm",
            )}
            title={title}
          >
            {title}
          </div>
        </div>
      </Link>
      {subtitle != null && subtitle !== "" && (
        <div className="min-w-0 truncate px-3 pb-3 text-xs text-muted-foreground">
          {subtitle}
        </div>
      )}
      {onInspect && (
        <Link
          to={to}
          params={params}
          aria-label={`Open detail page for ${title}`}
          title={`Open ${title}`}
          className="absolute top-2 right-2 flex size-11 items-center justify-center rounded-full border border-[var(--border)] bg-card/95 text-muted-foreground group-hover/shelf-card:opacity-100 hover:text-foreground focus-visible:opacity-100 focus-visible:outline-2 focus-visible:outline-ring md:size-8 md:opacity-0 pointer-coarse:opacity-100"
        >
          <ArrowUpRightIcon className="size-4" />
        </Link>
      )}
    </Panel>
  );
}

function ShelfSkeleton({
  compact = false,
  contactSheet = false,
}: {
  compact?: boolean;
  contactSheet?: boolean;
}) {
  return (
    <div className={shelfGridClass(compact, contactSheet)}>
      {Array.from({ length: 12 }, (_, i) =>
        contactSheet ? (
          <Skeleton key={i} className="size-8 rounded-none" />
        ) : (
          <Panel key={i} tone="default" flush>
            <Skeleton className="aspect-square w-full rounded-none" />
            <div className="space-y-2 px-2 py-2">
              <Skeleton className="h-3.5 w-3/4" />
              <Skeleton className="h-3 w-1/2" />
            </div>
          </Panel>
        ),
      )}
    </div>
  );
}

/**
 * Photo-first "shelf" grid with loading / empty / error states and optional
 * infinite-scroll. The reusable half of the Shelf/Table pattern — feed it items
 * and a `renderCard` (use ShelfCard) and pair it with a segmented `Picker`.
 * When `grouping` is set, each server section gets its own grid beneath a
 * header pinned under the app chrome.
 */
export function ShelfGrid<T>({
  items,
  renderCard,
  grouping,
  isLoading,
  error,
  infiniteScroll,
  emptyState,
  compact = false,
  contactSheet = false,
  getItemId,
  onRetry,
}: {
  items: T[];
  /** Must return a keyed element (e.g. a ShelfCard with `key`). */
  renderCard: (item: T) => ReactNode;
  getItemId?: (item: T) => string;
  grouping?: GroupConfig;
  isLoading?: boolean;
  error?: unknown;
  infiniteScroll?: InfiniteScrollControls;
  emptyState?: ReactNode;
  /** Local-only density choice; URL selection remains the shelf view. */
  compact?: boolean;
  /** Fixed-size, padding-free main-image tiles. */
  contactSheet?: boolean;
  onRetry?: () => void;
}) {
  const sentinelRef = useInfiniteScrollSentinel(
    infiniteScroll,
    "900px",
    items.length,
  );
  const failure = error ? (
    <div className="space-y-2 py-3">
      <ErrorDisplay error={error} />
      {onRetry && (
        <Button variant="outline" onClick={onRetry}>
          Retry
        </Button>
      )}
    </div>
  ) : null;
  if (error && items.length === 0) return failure;

  if (isLoading && items.length === 0)
    return <ShelfSkeleton compact={compact} contactSheet={contactSheet} />;

  if (items.length === 0) return <>{emptyState}</>;

  return (
    <div aria-busy={infiniteScroll?.isTransitioning ?? false}>
      {failure}
      <div
        className={grouping ? undefined : shelfGridClass(compact, contactSheet)}
        data-testid={contactSheet ? "entity-contact-sheet" : "entity-card-grid"}
        data-compact={compact ? "true" : "false"}
        inert={infiniteScroll?.isTransitioning ? true : undefined}
      >
        {grouping
          ? groupSections(items, grouping, (item) => {
              if (!getItemId)
                throw new Error(
                  "Grouped shelves require canonical record identity",
                );
              return getItemId(item);
            }).map((section) => (
              <section
                key={section.key}
                aria-label={section.label}
                className="pb-3"
              >
                <SectionHeader
                  title={section.label}
                  labelContent={section.labelContent}
                  count={section.count}
                  depth={section.depth}
                  collapsed={section.collapsed}
                  onToggle={section.onToggle}
                  onFilter={section.onFilter}
                  onExclude={section.onExclude}
                  excludeReason={section.excludeReason}
                  aside={section.aside}
                  labelledTotals={section.columnTotals}
                  actions={section.actions}
                  className="sticky top-[var(--app-chrome-top)] z-10 mb-3"
                />
                <div className={shelfGridClass(compact, contactSheet)}>
                  {section.items.map(renderCard)}
                </div>
              </section>
            ))
          : items.map(renderCard)}
      </div>
      {infiniteScroll && (
        <div
          ref={sentinelRef}
          className="flex min-h-10 items-center justify-center gap-2 py-3 text-xs text-muted-foreground"
        >
          {infiniteScroll.isFetchNextPageError ? (
            <>
              <span>Could not load more items</span>
              <button
                type="button"
                className="cursor-pointer font-medium text-link underline-offset-2 hover:underline"
                onClick={() => infiniteScroll.retryNextPage?.()}
              >
                Retry
              </button>
            </>
          ) : infiniteScroll.isFetchingNextPage ? (
            <>
              <Spinner size="sm" />
              <span>Loading more…</span>
            </>
          ) : null}
        </div>
      )}
    </div>
  );
}
