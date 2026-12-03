import { fieldValueOf } from "@cubby/schemas/field-envelope";
import type {
  ToolGalleryGroupBy,
  ToolGalleryGroupOut,
  ToolGalleryInventoryEntryOut,
  ToolGalleryItemOut,
} from "@cubby/schemas/project";
import { toolGalleryGroupBy } from "@cubby/schemas/project";
import { countLabel } from "@cubby/shared/pluralize";
import { ArrowClockwiseIcon } from "@phosphor-icons/react/dist/csr/ArrowClockwise";
import { MagnifyingGlassIcon } from "@phosphor-icons/react/dist/csr/MagnifyingGlass";
import { SquaresFourIcon } from "@phosphor-icons/react/dist/csr/SquaresFour";
import { WrenchIcon } from "@phosphor-icons/react/dist/csr/Wrench";
import {
  hashKey,
  useInfiniteQuery,
  useSuspenseInfiniteQuery,
} from "@tanstack/react-query";
import { CatchBoundary } from "@tanstack/react-router";
import { cn } from "cn";
import {
  type RefObject,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { z } from "zod";

import { EntityWorkbenchInspector } from "~/entity/entity-detail/entity-workbench-inspector";
import {
  type EntityPreviewRendererProps,
  useEntityPreview,
} from "~/entity/hooks/use-entity-preview";
import {
  GroupedFlow,
  type GroupedFlowGroup,
  groupedFlowSectionId,
  shelfGridClass,
} from "~/entity/table/shelf";
import { project } from "~/integrations/tanstack-query/generated/domains/project.gen";
import { formatCurrency } from "~/lib/number-format";
import { Picker } from "~/ui/combobox/picker";
import type { PickerOption } from "~/ui/combobox/picker-option";
import { FieldRecordValue } from "~/ui/derived/record-value";
import { EmptyState } from "~/ui/feedback/empty-state";
import { ErrorDisplay } from "~/ui/feedback/error-display";
import { QuerySection } from "~/ui/feedback/query-section";
import { Image } from "~/ui/media/image";
import { TileOverlay } from "~/ui/media/tile-overlay";
import { Button } from "~/ui/primitives/button";
import { Input } from "~/ui/primitives/input";
import { Skeleton } from "~/ui/primitives/skeleton";
import { Spinner } from "~/ui/primitives/spinner";
import { Badge } from "~/ui/reui/badge";
import { tryFormatAmount } from "~/ui/text/format-amount";
import { NoneValue } from "~/ui/text/none-value";

const PAGE_SIZE = 60;
const DIRECT_GROUP_JUMP_LIMIT = 10;

export interface ToolGalleryPageOperations {
  gallery: typeof project.toolGallery;
}

const productionOperations: ToolGalleryPageOperations = {
  gallery: project.toolGallery,
};

const GROUP_OPTIONS: ReadonlyArray<
  PickerOption & { value: ToolGalleryGroupBy }
> = [
  { value: "location", label: "Location" },
  { value: "brandName", label: "Manufacturer" },
  { value: "trade", label: "Trade" },
];

const GROUP_NOUN = {
  location: "location",
  brandName: "brand",
  trade: "trade",
} as const satisfies Record<ToolGalleryGroupBy, string>;

export type ToolGalleryPresentation = "cards" | "compact" | "flow";

function toolLocationPath(entry: ToolGalleryInventoryEntryOut): string {
  return [...entry.location.ancestors, entry.location]
    .map((part) => part.name)
    .join(" / ");
}

type ToolPlacementSummary = {
  label: string;
  mixed: boolean;
  installed: boolean;
};

function formatToolAmount(entry: ToolGalleryInventoryEntryOut): string {
  const amount = fieldValueOf(entry.fields.amount);
  return amount === null ? "—" : tryFormatAmount(amount);
}
function ToolAmount({ entry }: { entry: ToolGalleryInventoryEntryOut }) {
  const amount = fieldValueOf(entry.fields.amount);
  return (
    <FieldRecordValue record={entry} field="amount">
      {amount === null ? <NoneValue /> : tryFormatAmount(amount)}
    </FieldRecordValue>
  );
}

function toolPlacementSummary(
  entries: ToolGalleryInventoryEntryOut[],
): ToolPlacementSummary {
  const installed = entries.some((entry) => entry.placement === "installed");
  if (entries.length === 1) {
    return {
      label: formatToolAmount(entries[0]!),
      mixed: false,
      installed,
    };
  }
  const units = new Set(
    entries.flatMap((entry) => {
      const amount = fieldValueOf(entry.fields.amount);
      return amount ? [amount.unit] : [];
    }),
  );
  return {
    label: `${entries.length} placements${units.size > 1 ? " · Mixed amounts" : ""}`,
    mixed: units.size > 1,
    installed,
  };
}

function GallerySkeleton({ compact }: { compact: boolean }) {
  return (
    <div aria-label="Loading tool gallery" className={shelfGridClass(compact)}>
      {Array.from({ length: 12 }, (_, index) => (
        <div key={index} className="border border-[var(--border)] bg-card">
          <Skeleton className="aspect-square w-full rounded-none" />
          <div className="space-y-2 p-2">
            <Skeleton className="h-4 w-4/5" />
            <Skeleton className="h-3 w-3/5" />
            <Skeleton className="h-8 w-full" />
          </div>
        </div>
      ))}
    </div>
  );
}

function ToolCard({
  item,
  compact = false,
  current,
  describedBy,
  onInspect,
  onHover,
  onHoverEnd,
}: {
  item: ToolGalleryItemOut;
  compact?: boolean;
  current: boolean;
  describedBy?: string;
  onInspect: () => void;
  onHover: () => void;
  onHoverEnd: () => void;
}) {
  const placements = toolPlacementSummary(item.inventoryEntries);
  const identity = [fieldValueOf(item.fields.brandName), item.model]
    .filter(Boolean)
    .join(" · ");
  const shownEntries = item.inventoryEntries.slice(0, 2);

  return (
    <button
      type="button"
      aria-current={current ? "true" : undefined}
      aria-describedby={describedBy}
      onClick={onInspect}
      onMouseEnter={onHover}
      onMouseLeave={onHoverEnd}
      onFocus={onHover}
      onBlur={onHoverEnd}
      className={cn(
        "group flex h-full min-h-0 w-full flex-col overflow-hidden border bg-card text-left transition-colors duration-150 outline-none",
        "border-[var(--border)] hover:border-primary/50 hover:bg-muted/30 focus-visible:border-primary focus-visible:ring-2 focus-visible:ring-primary/25",
        current && "border-primary ring-1 ring-primary/20",
      )}
    >
      <div className="relative aspect-square w-full shrink-0 overflow-hidden bg-muted/20">
        <Image
          src={item.coverImageUrl ?? ""}
          alt={item.productName}
          // 6-column grid: ~270px per card on screens up to 1920px wide. Only an
          // ultra-wide monitor exceeds 320 (the 640-rung ceiling); accept a
          // softer tile there rather than fetching 2048 everywhere.
          displayWidth={compact ? 192 : 320}
          className="absolute inset-0 h-full w-full object-cover transition-transform duration-200 group-hover:scale-[1.015]"
          fallback={
            <div className="flex h-full w-full items-center justify-center bg-muted text-foreground">
              <WrenchIcon className="size-8" aria-hidden />
            </div>
          }
        />
        <TileOverlay count={item.extraImageCount} />
        {placements.installed ? (
          <Badge
            variant="slate"
            className="absolute top-1.5 left-1.5 bg-card/95"
          >
            Installed
          </Badge>
        ) : null}
      </div>

      <div className={cn("flex flex-1 flex-col p-2", !compact && "min-h-36")}>
        <h3
          title={item.productName}
          className={cn(
            "line-clamp-2 min-h-9 font-semibold text-foreground",
            compact ? "text-xs/4.5" : "text-sm/4.5",
          )}
        >
          {item.productName}
        </h3>
        <p
          className="mt-1 min-h-4 truncate text-xs text-muted-foreground"
          title={identity || undefined}
        >
          <FieldRecordValue record={item} field="brandName">
            {identity || "Unspecified maker"}
          </FieldRecordValue>
        </p>

        {compact ? (
          <p className="mt-1 text-2xs text-muted-foreground">
            {countLabel(item.inventoryEntries.length, "placement")}
          </p>
        ) : (
          <>
            <div className="mt-2 min-h-13 border-t border-[var(--border)] pt-2">
              {shownEntries.map((entry) => (
                <div
                  key={entry.id}
                  className="grid grid-cols-[minmax(0,1fr)_auto] items-baseline gap-2 text-2xs/4"
                >
                  <span
                    className="truncate text-muted-foreground"
                    title={toolLocationPath(entry)}
                  >
                    {toolLocationPath(entry)}
                  </span>
                  <span className="font-mono text-foreground tabular-nums">
                    <ToolAmount entry={entry} />
                  </span>
                </div>
              ))}
              {item.inventoryEntries.length > shownEntries.length ? (
                <p className="text-2xs text-muted-foreground">
                  +{item.inventoryEntries.length - shownEntries.length} more
                </p>
              ) : null}
            </div>

            <div className="mt-auto flex items-end justify-between gap-2 border-t border-[var(--border)] pt-2">
              <div className="min-w-0">
                <p className="font-mono text-2xs text-foreground tabular-nums">
                  {item.inventoryEntries.length === 1 ? (
                    <ToolAmount entry={item.inventoryEntries[0]!} />
                  ) : (
                    placements.label
                  )}
                </p>
                <p className="text-2xs text-muted-foreground">
                  {item.projectUseCount === 0
                    ? "No project uses"
                    : countLabel(item.projectUseCount, "project use")}
                </p>
              </div>
              {item.costPerProjectUse !== null ? (
                <span className="shrink-0 font-mono text-xs font-medium text-primary tabular-nums">
                  {formatCurrency(item.costPerProjectUse)}/use
                </span>
              ) : null}
            </div>
          </>
        )}
      </div>
    </button>
  );
}

function ToolInspectorSummary({ item }: { item: ToolGalleryItemOut }) {
  return (
    <section
      aria-label="Tool placements and usage"
      className="space-y-3 border-b border-border p-3"
    >
      <div className="space-y-2">
        {item.inventoryEntries.map((entry) => (
          <div
            key={entry.id}
            className="flex items-start justify-between gap-2"
          >
            <span className="min-w-0 text-xs text-muted-foreground">
              {toolLocationPath(entry)}
            </span>
            <span className="shrink-0 font-mono text-xs tabular-nums">
              <ToolAmount entry={entry} />
            </span>
          </div>
        ))}
      </div>
      <div className="flex flex-wrap items-baseline justify-between gap-2 text-xs">
        <span>
          {item.projectUseCount === 0
            ? "No project uses"
            : countLabel(item.projectUseCount, "project use")}
        </span>
        {item.costPerProjectUse !== null ? (
          <span className="font-mono text-primary tabular-nums">
            {formatCurrency(item.costPerProjectUse)}/use
          </span>
        ) : null}
      </div>
    </section>
  );
}

function EmptyGallery({
  query,
  onClear,
}: {
  query: string;
  onClear: () => void;
}) {
  return (
    <EmptyState
      size="page"
      className="min-h-72"
      icon={query ? MagnifyingGlassIcon : WrenchIcon}
      action={
        query ? (
          <Button variant="outline" onClick={onClear}>
            Clear search
          </Button>
        ) : undefined
      }
      description={
        <>
          {query
            ? `Nothing in the tool inventory matches “${query}”.`
            : "Products categorized as tools appear here once they have a live inventory placement."}
        </>
      }
    >
      {query ? "No matching tools" : "No inventoried tools"}
    </EmptyState>
  );
}

function GroupJumpBar({
  groupBy,
  groups,
  activeGroupKey,
  onJump,
}: {
  groupBy: ToolGalleryGroupBy;
  groups: ToolGalleryGroupOut[];
  activeGroupKey?: string;
  onJump: (groupKey: string) => void;
}) {
  if (groups.length < 2) return null;

  const noun = GROUP_NOUN[groupBy];
  const usesPicker = groups.length > DIRECT_GROUP_JUMP_LIMIT;
  return (
    <nav
      aria-label="Tool gallery sections"
      data-tool-group-jump-bar
      className="sticky top-[var(--app-chrome-top)] z-20 -mx-2 mb-4 border-y border-[var(--border)] bg-background px-2 py-2 md:-mx-6 md:px-6 xl:col-span-2"
    >
      <div className="flex min-w-0 items-center gap-2">
        <span className="shrink-0 eyebrow">Jump to</span>
        {usesPicker ? (
          <div className="min-w-0 flex-1 sm:max-w-sm">
            <Picker
              options={groups.map((group) => ({
                value: group.key,
                label: group.label,
                hint: String(group.itemCount),
              }))}
              value={activeGroupKey ?? null}
              onValueChange={(value) => {
                if (value !== null) onJump(value);
              }}
              placeholder={`Choose a ${noun}`}
              label={`Jump to ${noun}`}
              className="bg-card"
            />
          </div>
        ) : (
          <div className="flex min-w-0 flex-1 gap-1 overflow-x-auto py-0.5">
            {groups.map((group) => {
              const active = group.key === activeGroupKey;
              return (
                <Button
                  key={group.key}
                  type="button"
                  variant="ghost"
                  size="sm"
                  aria-current={active ? "location" : undefined}
                  onClick={() => onJump(group.key)}
                  className={cn(
                    "h-9 shrink-0 rounded-sm border border-transparent px-2 max-sm:h-11",
                    active && "border-border bg-muted text-foreground",
                  )}
                >
                  <span>{group.label}</span>
                  <span className="font-mono text-2xs text-muted-foreground tabular-nums">
                    {group.itemCount}
                  </span>
                </Button>
              );
            })}
          </div>
        )}
      </div>
    </nav>
  );
}

function useToolGroupNavigation({
  groupBy,
  query,
  section,
  groups,
  loadedPageCount,
  layoutKey,
  fetchNextPage,
  onSectionChange,
}: {
  groupBy: ToolGalleryGroupBy;
  query: string;
  section?: string;
  groups: ToolGalleryGroupOut[];
  loadedPageCount: number;
  layoutKey: string;
  fetchNextPage: () => Promise<{ isError: boolean }>;
  onSectionChange: (section: string | undefined) => void;
}) {
  const [visibleGroupKey, setVisibleGroupKey] = useState<string>();
  const jumpingRef = useRef<string | undefined>(undefined);
  const handledSectionRef = useRef<string | undefined>(undefined);
  const navigationVersionRef = useRef(0);

  useEffect(() => {
    navigationVersionRef.current += 1;
    setVisibleGroupKey(undefined);
    handledSectionRef.current = undefined;
    jumpingRef.current = undefined;
    return () => {
      navigationVersionRef.current += 1;
    };
  }, [groupBy, query]);

  const scrollToGroup = useCallback(
    async (groupKey: string, behavior: ScrollBehavior, force = false) => {
      const requestKey = `${groupBy}:${query}:${groupKey}`;
      if (!force && handledSectionRef.current === requestKey) return;
      if (jumpingRef.current === requestKey) return;
      const target = groups.find((group) => group.key === groupKey);
      if (!target) {
        onSectionChange(undefined);
        return;
      }

      jumpingRef.current = requestKey;
      const navigationVersion = navigationVersionRef.current + 1;
      navigationVersionRef.current = navigationVersion;
      try {
        const targetPage = Math.floor(target.startIndex / PAGE_SIZE);
        for (let page = loadedPageCount; page <= targetPage; page += 1) {
          const result = await fetchNextPage();
          if (result.isError) return;
          if (navigationVersion !== navigationVersionRef.current) return;
        }
        await new Promise<void>((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
        );
        if (navigationVersion !== navigationVersionRef.current) return;
        const targetSection = document.getElementById(
          groupedFlowSectionId(groupKey),
        );
        if (!targetSection) return;
        targetSection.scrollIntoView({ block: "start", behavior });
        handledSectionRef.current = requestKey;
        setVisibleGroupKey(groupKey);
      } finally {
        if (jumpingRef.current === requestKey) jumpingRef.current = undefined;
      }
    },
    [fetchNextPage, groupBy, groups, loadedPageCount, onSectionChange, query],
  );

  useEffect(() => {
    handledSectionRef.current = undefined;
  }, [layoutKey]);

  useEffect(() => {
    if (section) void scrollToGroup(section, "auto");
  }, [layoutKey, scrollToGroup, section]);

  useEffect(() => {
    const sections = Array.from(
      document.querySelectorAll<HTMLElement>(
        "[data-tool-gallery-group], [data-grouped-flow-group], [data-grouped-flow-item-group]",
      ),
    );
    if (sections.length === 0) return;

    const groupKeyFor = (node: HTMLElement) =>
      node.dataset.toolGalleryGroup ??
      node.dataset.groupedFlowGroup ??
      node.dataset.groupedFlowItemGroup;
    const updateVisibleGroup = () => {
      const jumpBar = document.querySelector<HTMLElement>(
        "[data-tool-group-jump-bar]",
      );
      const activationTop = jumpBar?.getBoundingClientRect().bottom ?? 104;
      const positioned = sections.map((node) => ({
        node,
        rect: node.getBoundingClientRect(),
      }));
      const eligible = positioned.filter(
        ({ rect }) => rect.top <= activationTop,
      );
      const closestTop = Math.max(
        ...eligible.map(({ rect }) => rect.top),
        Number.NEGATIVE_INFINITY,
      );
      const active =
        eligible
          .filter(({ rect }) => Math.abs(rect.top - closestTop) < 1)
          .sort((a, b) => a.rect.left - b.rect.left)[0]?.node ?? sections[0];
      const groupKey = active ? groupKeyFor(active) : undefined;
      if (groupKey !== undefined) setVisibleGroupKey(groupKey);
    };
    let frame: number | undefined;
    const scheduleUpdate = () => {
      if (frame !== undefined) cancelAnimationFrame(frame);
      frame = requestAnimationFrame(updateVisibleGroup);
    };
    const observer = new IntersectionObserver(scheduleUpdate, {
      rootMargin: "-104px 0px -70% 0px",
    });
    sections.forEach((node) => observer.observe(node));
    const resizeObserver = new ResizeObserver(scheduleUpdate);
    for (const parent of new Set(sections.map((node) => node.parentElement))) {
      if (parent) resizeObserver.observe(parent);
    }
    document.addEventListener("scroll", scheduleUpdate, true);
    window.addEventListener("resize", scheduleUpdate);
    scheduleUpdate();
    return () => {
      observer.disconnect();
      resizeObserver.disconnect();
      document.removeEventListener("scroll", scheduleUpdate, true);
      window.removeEventListener("resize", scheduleUpdate);
      if (frame !== undefined) cancelAnimationFrame(frame);
    };
  }, [groups, layoutKey, loadedPageCount]);

  const jumpToGroup = useCallback(
    (groupKey: string) => {
      onSectionChange(groupKey);
      setVisibleGroupKey(groupKey);
      void scrollToGroup(
        groupKey,
        window.matchMedia("(prefers-reduced-motion: reduce)").matches
          ? "auto"
          : "smooth",
        true,
      );
    },
    [onSectionChange, scrollToGroup],
  );

  return {
    activeGroupKey: visibleGroupKey ?? section ?? groups[0]?.key,
    jumpToGroup,
  };
}

function GalleryGroups({
  groups,
  presentation,
  groupMetadata,
  error,
  isFetchingNextPage,
  sentinelRef,
  currentProductId,
  onInspect,
  onHover,
  onHoverEnd,
  onRetryMore,
}: {
  groups: Map<string, ToolGalleryItemOut[]>;
  presentation: ToolGalleryPresentation;
  groupMetadata: Map<string, ToolGalleryGroupOut>;
  error: Error | null;
  isFetchingNextPage: boolean;
  sentinelRef: RefObject<HTMLDivElement | null>;
  currentProductId?: string;
  onInspect: (item: ToolGalleryItemOut) => void;
  onHover: (item: ToolGalleryItemOut) => void;
  onHoverEnd: (item: ToolGalleryItemOut) => void;
  onRetryMore: () => void;
}) {
  const compact = presentation !== "cards";
  const renderToolCard = (item: ToolGalleryItemOut, describedBy?: string) => (
    <ToolCard
      key={item.productId}
      item={item}
      compact={compact}
      current={currentProductId === item.productId}
      describedBy={describedBy}
      onInspect={() => onInspect(item)}
      onHover={() => onHover(item)}
      onHoverEnd={() => onHoverEnd(item)}
    />
  );
  const flowGroups: GroupedFlowGroup<ToolGalleryItemOut>[] = [
    ...groupMetadata,
  ].flatMap(([groupKey, metadata]) => {
    const groupItems = groups.get(groupKey);
    return groupItems
      ? [
          {
            id: groupKey,
            label: metadata.label,
            count: metadata.itemCount,
            items: groupItems,
          },
        ]
      : [];
  });

  return (
    <div className="space-y-6">
      {presentation === "flow" ? (
        <GroupedFlow
          groups={flowGroups}
          getItemKey={(item) => item.productId}
          dividerAccentClassName="bg-border"
          renderItem={(item, _group, headingId) =>
            renderToolCard(item, headingId)
          }
        />
      ) : (
        [...groups].map(([groupKey, groupItems]) => {
          const metadata = groupMetadata.get(groupKey);
          const sectionId = groupedFlowSectionId(groupKey);
          const headingId = `${sectionId}-heading`;
          return (
            <section
              key={groupKey}
              id={sectionId}
              data-tool-gallery-group={groupKey}
              aria-labelledby={headingId}
              className="scroll-mt-28 md:scroll-mt-24"
            >
              <div className="mb-2 flex items-baseline gap-2 border-b border-border pb-2">
                <h2
                  id={headingId}
                  className="text-sm font-semibold text-foreground"
                >
                  {metadata?.label ?? groupItems[0]?.groupLabel}
                </h2>
                <span className="font-mono text-2xs text-muted-foreground tabular-nums">
                  {metadata?.itemCount ?? groupItems.length}
                </span>
              </div>
              <div className={shelfGridClass(compact)}>
                {groupItems.map((item) => renderToolCard(item))}
              </div>
            </section>
          );
        })
      )}

      {error ? (
        <div className="space-y-2">
          <ErrorDisplay error={error} />
          <Button variant="outline" size="sm" onClick={onRetryMore}>
            Retry loading more
          </Button>
        </div>
      ) : null}
      <div
        ref={sentinelRef}
        className="flex h-11 items-center justify-center text-xs text-muted-foreground"
        aria-hidden={!isFetchingNextPage}
      >
        {isFetchingNextPage ? (
          <>
            <Spinner size="sm" />
            <span className="ml-1.5">Loading more tools…</span>
          </>
        ) : null}
      </div>
    </div>
  );
}

/** The gallery's first-page read for a search and grouping; the route loader starts it. */
export function toolGalleryQueryOptions(
  gallery: ToolGalleryPageOperations["gallery"],
  { query, groupBy }: { query: string; groupBy: ToolGalleryGroupBy },
) {
  return gallery.infiniteQueryOptions(
    {
      search: query || undefined,
      groupBy,
      pagination: { pageIndex: 0, pageSize: PAGE_SIZE },
    },
    {
      initialPageParam: 0,
      pageParamSchema: z.number().int().nonnegative(),
      page: (input, pageIndex) => ({
        ...input,
        pagination: { ...input.pagination, pageIndex },
      }),
      getNextPageParam: (lastPage) =>
        lastPage.meta.hasNextPage ? lastPage.meta.pageIndex + 1 : undefined,
    },
  );
}

type ToolGalleryQueryOptions = ReturnType<typeof toolGalleryQueryOptions>;

export function ToolGalleryPage({
  query,
  presentation = "cards",
  groupBy,
  section,
  onQueryChange,
  onGroupByChange,
  onSectionChange,
  operations = productionOperations,
}: {
  query: string;
  presentation?: ToolGalleryPresentation;
  groupBy: ToolGalleryGroupBy;
  section?: string;
  onQueryChange: (query: string | undefined) => void;
  onGroupByChange: (groupBy: ToolGalleryGroupBy) => void;
  onSectionChange: (section: string | undefined) => void;
  operations?: ToolGalleryPageOperations;
}) {
  const compact = presentation !== "cards";
  const [draftQuery, setDraftQuery] = useState(query);
  const [inspectedItem, setInspectedItem] = useState<ToolGalleryItemOut | null>(
    null,
  );
  useEffect(() => setDraftQuery(query), [query]);
  useEffect(() => {
    if (draftQuery === query) return;
    const timeout = setTimeout(
      () => onQueryChange(draftQuery.trim() || undefined),
      250,
    );
    return () => clearTimeout(timeout);
  }, [draftQuery, onQueryChange, query]);

  const options = useMemo(
    () => toolGalleryQueryOptions(operations.gallery, { query, groupBy }),
    [groupBy, operations.gallery, query],
  );
  // Query keys own search and grouping: a new scope mounts fresh boundaries,
  // so the previous scope's tools never stand in for the new one.
  const readKey = hashKey(options.queryKey);
  // Cache-only: the inspector's latest copy of its tool, and the totals'
  // re-arm after a retried read succeeds.
  const cached = useInfiniteQuery({ ...options, enabled: false });
  const currentItem =
    cached.data?.pages
      .flatMap((page) => page.items)
      .find((item) => item.productId === inspectedItem?.productId) ??
    inspectedItem;
  const renderInspector = useCallback(
    ({ preview, onClose }: EntityPreviewRendererProps) => (
      <EntityWorkbenchInspector
        entity="product"
        id={preview.id}
        onClose={onClose}
        overviewSupplement={
          currentItem?.productId === preview.id ? (
            <ToolInspectorSummary item={currentItem} />
          ) : undefined
        }
      />
    ),
    [currentItem],
  );
  const {
    inspectRow,
    onRowHover,
    onRowHoverEnd,
    preview,
    PreviewSheet,
    dockedInspector,
    inspectorToggle,
  } = useEntityPreview("product", {
    responsiveInspector: true,
    renderInspector,
  });

  return (
    <>
      <div className="mb-4 flex flex-col gap-2 border-b border-[var(--border)] pb-3 sm:flex-row sm:items-center">
        <label
          htmlFor="tool-gallery-search"
          className="relative min-w-0 flex-1 sm:max-w-md"
        >
          <MagnifyingGlassIcon className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground" />
          <span className="sr-only">Search inventoried tools</span>
          <Input
            id="tool-gallery-search"
            value={draftQuery}
            onChange={(event) => setDraftQuery(event.target.value)}
            placeholder="Search tools, makers, tags, or locations"
            className="pl-8"
          />
        </label>
        <div className="flex items-center gap-2">
          <span className="shrink-0 eyebrow">Group by</span>
          <Picker
            mode="choose"
            className="w-40"
            inputId="tool-gallery-group"
            label="Group by"
            options={GROUP_OPTIONS}
            value={groupBy}
            onValueChange={(value) =>
              onGroupByChange(toolGalleryGroupBy.parse(value))
            }
          />
        </div>
        <CatchBoundary
          key={readKey}
          getResetKey={() => cached.dataUpdatedAt}
          errorComponent={NoTotals}
        >
          <Suspense fallback={null}>
            <GalleryTotals options={options} />
          </Suspense>
        </CatchBoundary>
        {inspectorToggle}
      </div>

      <div
        className={cn(
          "min-w-0",
          dockedInspector &&
            "xl:grid xl:grid-cols-[minmax(0,1fr)_var(--side-panel-width)]",
        )}
      >
        <QuerySection
          key={readKey}
          title="the tool gallery"
          fallback={
            <div className="min-w-0">
              <GallerySkeleton compact={compact} />
            </div>
          }
        >
          <GalleryResults
            options={options}
            query={query}
            groupBy={groupBy}
            section={section}
            presentation={presentation}
            currentProductId={preview?.id}
            onSectionChange={onSectionChange}
            onClearQuery={() => setDraftQuery("")}
            onInspect={(item) => {
              setInspectedItem(item);
              inspectRow({
                id: item.productId,
                original: { id: item.productId },
              });
            }}
            onHover={(item) =>
              onRowHover({
                id: item.productId,
                original: { id: item.productId },
              })
            }
            onHoverEnd={(item) =>
              onRowHoverEnd({
                id: item.productId,
                original: { id: item.productId },
              })
            }
          />
        </QuerySection>
        {dockedInspector ? (
          <aside className="hidden max-h-[calc(100vh-10rem)] overflow-y-auto border border-l-0 border-[var(--border)] bg-card xl:sticky xl:top-20 xl:block xl:self-start">
            {dockedInspector}
          </aside>
        ) : null}
      </div>
      <PreviewSheet />
    </>
  );
}

const NoTotals = () => null;

/** The toolbar's totals; a failed read shows once, in the gallery's section. */
function GalleryTotals({ options }: { options: ToolGalleryQueryOptions }) {
  const totals = useSuspenseInfiniteQuery(options).data.pages[0]?.totals;
  if (!totals) return null;
  return (
    <div className="flex items-center gap-1.5 text-xs text-muted-foreground sm:ml-auto">
      <SquaresFourIcon className="size-3.5 text-muted-foreground" />
      <span className="font-mono tabular-nums">
        {totals.products} tools · {totals.placements} placements
      </span>
    </div>
  );
}

/**
 * The jump bar and the grouped tools of one scope. Both are items of the
 * page's grid, so the jump bar spans the docked inspector's column.
 */
function GalleryResults({
  options,
  query,
  groupBy,
  section,
  presentation,
  currentProductId,
  onSectionChange,
  onClearQuery,
  onInspect,
  onHover,
  onHoverEnd,
}: {
  options: ToolGalleryQueryOptions;
  query: string;
  groupBy: ToolGalleryGroupBy;
  section?: string;
  presentation: ToolGalleryPresentation;
  currentProductId?: string;
  onSectionChange: (section: string | undefined) => void;
  onClearQuery: () => void;
  onInspect: (item: ToolGalleryItemOut) => void;
  onHover: (item: ToolGalleryItemOut) => void;
  onHoverEnd: (item: ToolGalleryItemOut) => void;
}) {
  const sentinelRef = useRef<HTMLDivElement>(null);
  const {
    data,
    error,
    fetchNextPage,
    hasNextPage,
    isFetchingNextPage,
    refetch,
  } = useSuspenseInfiniteQuery(options);

  useEffect(() => {
    const sentinel = sentinelRef.current;
    if (!sentinel || !hasNextPage) return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries[0]?.isIntersecting && !isFetchingNextPage) {
          void fetchNextPage({ cancelRefetch: false });
        }
      },
      { rootMargin: "500px" },
    );
    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [fetchNextPage, hasNextPage, isFetchingNextPage]);

  const pages = data.pages;
  const items = useMemo(() => {
    const seen = new Set<string>();
    return pages
      .flatMap((page) => page.items)
      .filter((item) => {
        if (seen.has(item.productId)) return false;
        seen.add(item.productId);
        return true;
      });
  }, [pages]);
  const groups = useMemo(() => {
    const result = new Map<string, ToolGalleryItemOut[]>();
    for (const item of items) {
      const current = result.get(item.groupKey) ?? [];
      current.push(item);
      result.set(item.groupKey, current);
    }
    return result;
  }, [items]);
  const groupOptions = useMemo(() => pages[0]?.groups ?? [], [pages]);
  const groupMetadata = useMemo(
    () => new Map(groupOptions.map((group) => [group.key, group])),
    [groupOptions],
  );
  const loadNextPage = useCallback(
    () => fetchNextPage({ cancelRefetch: false }),
    [fetchNextPage],
  );
  const { activeGroupKey, jumpToGroup } = useToolGroupNavigation({
    groupBy,
    query,
    section,
    groups: groupOptions,
    loadedPageCount: pages.length,
    layoutKey: presentation,
    fetchNextPage: loadNextPage,
    onSectionChange,
  });

  let content;
  if (error && items.length === 0) {
    content = (
      <div className="space-y-3">
        <ErrorDisplay error={error} />
        <Button variant="outline" onClick={() => void refetch()}>
          <ArrowClockwiseIcon /> Retry
        </Button>
      </div>
    );
  } else if (items.length === 0) {
    content = <EmptyGallery query={query} onClear={onClearQuery} />;
  } else {
    content = (
      <GalleryGroups
        groups={groups}
        presentation={presentation}
        groupMetadata={groupMetadata}
        error={error}
        isFetchingNextPage={isFetchingNextPage}
        sentinelRef={sentinelRef}
        currentProductId={currentProductId}
        onInspect={onInspect}
        onHover={onHover}
        onHoverEnd={onHoverEnd}
        onRetryMore={() => void fetchNextPage()}
      />
    );
  }

  return (
    <>
      <GroupJumpBar
        groupBy={groupBy}
        groups={groupOptions}
        activeGroupKey={activeGroupKey}
        onJump={jumpToGroup}
      />
      <div className="min-w-0">{content}</div>
    </>
  );
}
