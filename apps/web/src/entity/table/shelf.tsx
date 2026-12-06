import type { Entity } from "@cubby/schemas/entity";
import { ArrowUpRightIcon } from "@phosphor-icons/react/dist/csr/ArrowUpRight";
import { Link } from "@tanstack/react-router";
import { cn } from "cn";
import { Fragment, type ReactNode } from "react";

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
 * desktop inspector simply yields fewer columns. Standard targets 6-7 dense
 * cards across a 1440px desktop pane; compact targets 10+.
 */
const shelfGridClass = (compact = false, contactSheet = false) =>
  contactSheet
    ? "grid gap-px [grid-template-columns:repeat(auto-fill,32px)]"
    : compact
      ? "grid gap-1.5 [grid-template-columns:repeat(auto-fill,minmax(min(100%,6.5rem),1fr))]"
      : "grid gap-2 [grid-template-columns:repeat(auto-fill,minmax(min(11.5rem,calc((100%_-_0.5rem)/2)),1fr))]";

/** The largest display transform the standard shelf card needs. */
const SHELF_CARD_DISPLAY_WIDTH = 220;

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
      className="relative flex h-full w-full flex-col items-center justify-center gap-1.5 bg-[var(--brand-paper-alt)] text-muted-foreground"
      aria-hidden
    >
      <RecordEmoji
        entity={entity}
        record={record}
        size={compact ? 18 : 26}
        className={compact ? "size-4.5 opacity-45" : "size-6.5 opacity-45"}
      />
      {!compact && (
        <span className="text-2xs font-medium tracking-[0.01em] text-muted-foreground/55">
          No photo
        </span>
      )}
    </div>
  );
}

/** A dense image-led card: framed photo (no redundant hover overlay) + structured metadata. */
export function ShelfCard({
  to,
  params,
  image,
  media,
  title,
  figure,
  subtitle,
  facts,
  metaBadge,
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
  /** Primary tabular figure (price, cost, amount) lifted to the leading meta slot. */
  figure?: ReactNode;
  /** Fallback single-line subtitle when structured facts are not supplied. */
  subtitle?: ReactNode;
  /** Up to 3 concise secondary metadata facts (category, brand, location, status). */
  facts?: readonly { key: string; node: ReactNode }[];
  /** Quiet status icon pinned to the trailing edge of the metadata bar (e.g. quality). */
  metaBadge?: ReactNode;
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
  const visibleFacts = facts ?? [];
  const leadFact = figure != null ? undefined : visibleFacts[0];
  const trailingFacts = figure != null ? visibleFacts : visibleFacts.slice(1);
  const inlineFact = trailingFacts[0];
  const extraFacts = compact ? [] : trailingFacts.slice(1);
  const hasStructuredMeta =
    figure != null ||
    leadFact != null ||
    inlineFact != null ||
    metaBadge != null;

  return (
    <Panel
      tone="default"
      flush
      data-entity-card
      className={cn(
        "group/shelf-card relative flex min-w-0 flex-col rounded-md transition-[border-color,background-color] duration-150 [content-visibility:auto] hover:border-foreground/20 hover:bg-muted/35",
        compact
          ? "[contain-intrinsic-size:auto_150px]"
          : "[contain-intrinsic-size:auto_210px]",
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
        <div
          className={cn(
            "relative w-full overflow-hidden border-b border-border/60 bg-muted/25",
            compact ? "aspect-square" : "aspect-[5/4]",
          )}
        >
          {media ?? (
            <div
              className={cn(
                "relative h-full w-full",
                image && (compact ? "p-1" : "p-1.5"),
              )}
            >
              <Image
                src={image ?? ""}
                alt={title}
                preview={false}
                displayWidth={compact ? 128 : SHELF_CARD_DISPLAY_WIDTH}
                className="h-full w-full rounded-[3px]"
                fallback={
                  <ShelfIdentityFallback
                    entity={entity}
                    compact={compact}
                    record={record}
                  />
                }
              />
            </div>
          )}
          {badgeSlot != null && (
            <div className="absolute top-1.5 left-1.5 rounded-sm bg-black/65 p-1 text-white backdrop-blur-[2px]">
              {badgeSlot}
            </div>
          )}
          <TileOverlay count={extraCount} />
        </div>
        <div
          className={cn(
            "flex min-w-0 flex-1 flex-col justify-between gap-1",
            compact ? "px-2 py-1.5" : "px-2.5 py-2",
          )}
        >
          <div
            className={cn(
              "leading-[1.3] font-medium text-foreground",
              compact ? "line-clamp-1 text-xs" : "line-clamp-2 text-xs",
            )}
            title={title}
          >
            {title}
          </div>
          {hasStructuredMeta ? (
            <div className="flex min-w-0 flex-col gap-0.5">
              <div className="flex min-w-0 items-center justify-between gap-1.5">
                <div className="flex min-w-0 flex-1 items-center gap-1.5 overflow-hidden">
                  {figure != null ? (
                    <span className="shrink-0 font-mono text-xs leading-none font-medium text-foreground tabular-nums">
                      {figure}
                    </span>
                  ) : leadFact ? (
                    <span className="min-w-0 truncate text-2xs leading-tight text-muted-foreground">
                      {leadFact.node}
                    </span>
                  ) : null}
                  {inlineFact && !compact ? (
                    <span className="min-w-0 truncate text-2xs leading-tight text-muted-foreground">
                      {inlineFact.node}
                    </span>
                  ) : null}
                </div>
                {metaBadge != null && (
                  <span className="shrink-0">{metaBadge}</span>
                )}
              </div>
              {extraFacts.length > 0 && (
                <div className="flex min-w-0 items-center gap-1 overflow-hidden text-2xs leading-tight text-muted-foreground/80">
                  {extraFacts.map((fact, index) => (
                    <Fragment key={fact.key}>
                      {index > 0 && (
                        <span aria-hidden className="shrink-0 opacity-50">
                          ·
                        </span>
                      )}
                      <span className="min-w-0 truncate">{fact.node}</span>
                    </Fragment>
                  ))}
                </div>
              )}
            </div>
          ) : subtitle != null && subtitle !== "" ? (
            <div className="min-w-0 truncate text-2xs leading-tight text-muted-foreground">
              {subtitle}
            </div>
          ) : null}
        </div>
      </Link>
      {onInspect && (
        <Link
          to={to}
          params={params}
          aria-label={`Open detail page for ${title}`}
          title={`Open ${title}`}
          className="absolute top-1.5 right-1.5 flex size-9 items-center justify-center rounded-sm border border-border/80 bg-card/90 text-muted-foreground backdrop-blur-[2px] transition-[opacity,color,transform] duration-150 group-hover/shelf-card:opacity-100 hover:text-foreground focus-visible:opacity-100 focus-visible:outline-2 focus-visible:outline-ring active:scale-95 md:size-6 md:opacity-0 pointer-coarse:opacity-100"
        >
          <ArrowUpRightIcon className="size-3.5" />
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
          <Panel key={i} tone="default" flush className="rounded-md">
            <Skeleton
              className={cn(
                "w-full rounded-none",
                compact ? "aspect-square" : "aspect-[5/4]",
              )}
            />
            <div className="space-y-1.5 px-2.5 py-2">
              <Skeleton className="h-3 w-4/5" />
              <Skeleton className="h-2.5 w-1/2" />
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
