import type { Entity } from "@cubby/schemas/entity";
import { Link } from "@tanstack/react-router";
import { cn } from "cn";
import type { MouseEvent, ReactNode } from "react";

import { RecordEmoji } from "~/entity/components/record-emoji";
import { SectionHeader } from "~/ui/data-ink/table/section-header";
import {
  type GroupConfig,
  groupSections,
} from "~/ui/data-ink/table/use-grouped-list";
import { Image } from "~/ui/domain/image";
import { RecordPillHost } from "~/ui/domain/record-pill";
import { TileOverlay } from "~/ui/domain/tile-overlay";
import { OpenIcon } from "~/ui/icons/open.gen";
import { Button } from "~/ui/primitives/button";
import { ErrorDisplay } from "~/ui/primitives/error-display";
import { LoadingLine } from "~/ui/primitives/loading-line";
import { Skeleton } from "~/ui/primitives/skeleton";
import { Panel } from "~/ui/surfaces/panel";

import type { InfiniteScrollControls } from "../hooks/use-infinite-table-list";
import { useInfiniteScrollSentinel } from "./use-infinite-scroll-sentinel";

/**
 * Card grids adapt to the work surface rather than the viewport: an open
 * desktop inspector yields fewer columns while keeping each card wide enough
 * for labels, pills, and dates to read without cramped mid-word truncation.
 */
const shelfGridClass = (compact = false, contactSheet = false) =>
  contactSheet
    ? "grid gap-px [grid-template-columns:repeat(auto-fill,32px)]"
    : compact
      ? "grid gap-2 [grid-template-columns:repeat(auto-fill,minmax(min(9rem,calc((100%_-_0.5rem)/2)),1fr))]"
      : "grid gap-3.5 [grid-template-columns:repeat(auto-fill,minmax(min(16.5rem,100%),1fr))]";

/** The largest display transform the standard shelf card needs. */
const SHELF_CARD_DISPLAY_WIDTH = 320;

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
      className="relative flex h-full w-full flex-col items-center justify-center gap-1.5 bg-well text-muted-foreground"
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
  /** Up to 5 structured metadata facts (category, brand, location, person, date, note). */
  facts?: readonly {
    key: string;
    label?: string;
    node: ReactNode;
    isNote?: boolean;
  }[];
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
  const noteFact = compact
    ? undefined
    : visibleFacts.find((fact) => fact.isNote);
  const nonNoteFacts = visibleFacts.filter((fact) => !fact.isNote);
  const leadFact = nonNoteFacts[0];
  const ledgerFacts = compact ? [] : nonNoteFacts.slice(1, 5);
  const hasLeadBand = leadFact != null || metaBadge != null;
  const hasLedgerBand = ledgerFacts.length > 0 || noteFact != null;

  const handleCardClick = (event: MouseEvent<HTMLAnchorElement>) => {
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
  };

  return (
    <Panel
      tone="default"
      flush
      data-entity-card
      className={cn(
        "group/shelf-card relative flex min-w-0 flex-col overflow-hidden rounded-sheet border border-border transition-[border-color,box-shadow] duration-150 [content-visibility:auto] hover:border-hairline-strong hover:shadow-sheet",
        compact
          ? "[contain-intrinsic-size:auto_168px]"
          : "[contain-intrinsic-size:auto_320px]",
        selected && "border-primary ring-1 ring-primary",
      )}
      onMouseEnter={onRowHover}
      onMouseLeave={onRowHoverEnd}
    >
      <div
        className={cn(
          "relative w-full shrink-0 overflow-hidden border-b border-border/70",
          image ? "bg-[var(--orchard-image-well)]" : "bg-well",
          compact ? "aspect-square" : "aspect-[16/11]",
        )}
      >
        {media ?? (
          <div
            className={cn(
              "relative h-full w-full",
              image && (compact ? "p-1.5" : "p-3"),
            )}
          >
            <Image
              src={image ?? ""}
              alt={title}
              preview={false}
              displayWidth={compact ? 140 : SHELF_CARD_DISPLAY_WIDTH}
              className="h-full w-full rounded-[4px]"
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
          <div className="absolute top-2 left-2 z-10 rounded-chip bg-black/65 p-1 text-white backdrop-blur-[2px]">
            {badgeSlot}
          </div>
        )}
        <TileOverlay count={extraCount} />
      </div>
      <RecordPillHost host="strip">
        <div
          className={cn(
            "flex min-w-0 flex-1 flex-col",
            compact ? "gap-1 px-2.5 py-2" : "gap-2.5 px-3.5 py-3",
          )}
        >
          <div className="flex min-w-0 flex-col gap-1.5">
            <div className="flex min-w-0 items-start justify-between gap-2.5">
              <Link
                to={to}
                params={params}
                aria-label={title}
                aria-current={selected ? "true" : undefined}
                onClick={handleCardClick}
                className={cn(
                  "min-w-0 flex-1 font-semibold text-foreground-strong after:absolute after:inset-0 focus-visible:outline-none focus-visible:after:rounded-sheet focus-visible:after:outline-2 focus-visible:after:-outline-offset-2 focus-visible:after:outline-ring",
                  compact
                    ? "line-clamp-1 text-xs leading-[1.3]"
                    : "line-clamp-2 text-[14px] leading-[1.35]",
                )}
                title={title}
              >
                {title}
              </Link>
              {figure != null && (
                <span
                  className={cn(
                    "shrink-0 font-mono font-semibold text-foreground-strong tabular-nums",
                    compact
                      ? "text-xs leading-[1.3]"
                      : "text-[14px] leading-[1.35]",
                  )}
                >
                  {figure}
                </span>
              )}
            </div>
            {hasLeadBand ? (
              <div className="flex min-w-0 items-center justify-between gap-2">
                <div className="min-w-0 flex-1 truncate text-xs leading-tight text-muted-foreground [&_a]:relative [&_a]:z-10">
                  {leadFact?.node}
                </div>
                {metaBadge != null && (
                  <span className="relative z-10 shrink-0">{metaBadge}</span>
                )}
              </div>
            ) : subtitle != null && subtitle !== "" ? (
              <div className="min-w-0 truncate text-xs leading-tight text-muted-foreground">
                {subtitle}
              </div>
            ) : null}
          </div>
          {hasLedgerBand && (
            <div className="flex min-w-0 flex-col gap-2 border-t border-hairline-soft pt-2.5">
              {ledgerFacts.length > 0 && (
                <dl className="flex min-w-0 flex-col gap-1.5">
                  {ledgerFacts.map((fact) => (
                    <div
                      key={fact.key}
                      className="flex min-w-0 items-center justify-between gap-3 text-xs leading-tight"
                    >
                      {fact.label ? (
                        <dt className="shrink-0 text-2xs font-medium text-muted-foreground">
                          {fact.label}
                        </dt>
                      ) : null}
                      <dd className="flex min-w-0 flex-1 items-center justify-end overflow-hidden text-right text-xs text-foreground [&_a]:relative [&_a]:z-10">
                        <span className="min-w-0 truncate [&_[data-stacked-value]]:inline-flex [&_[data-stacked-value]]:max-w-full [&_[data-stacked-value]]:justify-end">
                          {fact.node}
                        </span>
                      </dd>
                    </div>
                  ))}
                </dl>
              )}
              {noteFact && (
                <p className="line-clamp-2 text-xs leading-[1.4] text-muted-foreground">
                  {noteFact.node}
                </p>
              )}
            </div>
          )}
        </div>
      </RecordPillHost>
      {onInspect && (
        <Link
          to={to}
          params={params}
          aria-label={`Open detail page for ${title}`}
          title={`Open ${title}`}
          className="absolute top-2 right-2 z-20 flex size-9 items-center justify-center rounded-control border border-border/80 bg-card/90 text-muted-foreground backdrop-blur-[2px] transition-[opacity,color,transform] duration-150 group-hover/shelf-card:opacity-100 hover:text-foreground focus-visible:opacity-100 focus-visible:outline-2 focus-visible:outline-ring active:scale-95 md:size-6 md:opacity-0 pointer-coarse:opacity-100"
        >
          <OpenIcon className="size-3.5" />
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
          <Panel
            key={i}
            tone="default"
            flush
            className="overflow-hidden rounded-sheet"
          >
            <Skeleton
              className={cn(
                "w-full rounded-none",
                compact ? "aspect-square" : "aspect-[16/11]",
              )}
            />
            <div className="space-y-2 px-3.5 py-3">
              <Skeleton className="h-4 w-4/5" />
              <Skeleton className="h-3 w-1/2" />
              {!compact && (
                <div className="space-y-1.5 border-t border-hairline-soft pt-2.5">
                  <Skeleton className="h-3 w-full" />
                  <Skeleton className="h-3 w-3/4" />
                </div>
              )}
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
                  icon={section.icon}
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
            <LoadingLine label="Loading more…" />
          ) : null}
        </div>
      )}
    </div>
  );
}
