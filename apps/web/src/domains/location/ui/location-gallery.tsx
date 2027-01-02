import { fieldValueOf } from "@cubby/schemas/field-envelope";
import { fieldEmptyLabel } from "@cubby/schemas/field-envelope-presentation";
import { publicImageUrl } from "@cubby/schemas/image-summary";
import type {
  LocationTreeNode,
  InventoryItemForTree,
  LocationType,
} from "@cubby/schemas/location";
import { Link } from "@tanstack/react-router";
import { cn } from "cn";
import { memo, useEffect, useMemo, useRef, useState } from "react";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { EntityQualityFact } from "~/entity/display/data-quality-value";
import { EntityIcon } from "~/entity/entities";
import {
  EntityDisplayImagesProvider,
  useEntityDisplayImage,
} from "~/entity/entity-media/entity-display-images";
import { useLocationTree } from "~/entity/hooks/use-location-tree";
import { LocationBreadcrumb } from "~/entity/presentation/location-breadcrumb";
import { LocationIcon } from "~/entity/presentation/location-icons";
import { useHydrated } from "~/lib/hooks/use-hydrated";
import { useIsMobile } from "~/lib/hooks/use-mobile";
import { formatCurrency } from "~/lib/number-format";
import { knownStockValue } from "~/lib/pricing-counts";
import { toggleInSet } from "~/lib/toggle-in-set";
import { Visualization, visualizationState } from "~/ui/data-ink/visualization";
import { Image } from "~/ui/domain/image";
import { ChevronRightIcon } from "~/ui/icons/chevron-right.gen";
import { FieldRecordValue } from "~/ui/machinery/record-value";
import { Button } from "~/ui/primitives/button";
import { tryFormatAmount } from "~/ui/primitives/format-amount";
import { NoneValue } from "~/ui/primitives/none-value";

import { GalleryHeader, type EmptyFilter } from "./gallery-header";
import { GallerySidebar } from "./gallery-sidebar";
import {
  filterLocationTree,
  indexLocations,
  locationPath,
} from "./location-browser-model";
import { LocationVisual } from "./location-visual";

/** Name, contents, here, total, value and quality, shared with the header. */
const ROW_GRID =
  "grid min-w-0 grid-cols-[minmax(0,1fr)_auto_auto_auto] items-center gap-x-3 md:grid-cols-[minmax(9rem,16rem)_minmax(0,1fr)_2.5rem_2.5rem_5.5rem_3rem]";
const COUNT_CELL =
  "text-end font-mono text-xs text-muted-foreground tabular-nums";

export function LocationGallery() {
  const query = useLocationTree();
  const hydrated = useHydrated();
  const state = visualizationState({
    data: hydrated ? query.data : undefined,
    isLoading: !hydrated || query.isLoading,
    error: hydrated ? query.error : null,
    empty: query.data?.length === 0,
    onRetry: () => void query.refetch(),
  });
  return (
    <Visualization
      state={state}
      message="No locations yet."
      subMessage="Create a location to start browsing your household."
    >
      {query.data && <LocationBrowser data={query.data} />}
    </Visualization>
  );
}

/** A compact outline indexes one continuous gallery; disclosure only hides contents. */
function LocationBrowser({ data }: { data: LocationTreeNode[] }) {
  const index = useMemo(() => indexLocations(data), [data]);
  const isMobile = useIsMobile();
  const [sidebarCollapsed, setSidebarCollapsed] = useState<boolean>();
  const collapsed = sidebarCollapsed ?? isMobile;
  const [query, setQuery] = useState("");
  const [type, setType] = useState<LocationType | null>(null);
  const [status, setStatus] = useState<EmptyFilter>("all");
  const [selected, setSelected] = useState<string>();
  const overviewRef = useRef<HTMLElement>(null);
  const sectionRefs = useRef(new Map<string, HTMLElement>());
  const priorSelection = useRef<string | undefined>(undefined);
  const [expanded, setExpanded] = useState(() => index.initiallyExpanded);
  const filtered = useMemo(
    () => filterLocationTree(data, { query, type, status }),
    [data, query, type, status],
  );
  const visibleIndex = useMemo(
    () => indexLocations(filtered.locations),
    [filtered.locations],
  );
  const selectedId =
    selected && visibleIndex.byId.has(selected) ? selected : undefined;
  const entries = useMemo(() => {
    const result: { location: LocationTreeNode; depth: number }[] = [];
    const visit = (locations: LocationTreeNode[], depth: number) => {
      for (const location of locations) {
        result.push({ location, depth });
        visit(location.children ?? [], depth + 1);
      }
    };
    visit(filtered.locations, 0);
    return result;
  }, [filtered.locations]);
  const path = locationPath(selectedId, index);

  useEffect(() => {
    const viewport = overviewRef.current;
    if (!viewport) return;
    let frame = 0;
    const update = () => {
      frame = 0;
      // Sections stay in document order; find the current heading without
      // measuring every location on each frame of a large gallery scroll.
      let low = 0;
      let high = entries.length - 1;
      let active = entries[0]?.location.id;
      while (low <= high) {
        const middle = Math.floor((low + high) / 2);
        const id = entries[middle]?.location.id;
        const section = id ? sectionRefs.current.get(id) : undefined;
        if (section && section.offsetTop <= viewport.scrollTop + 2) {
          active = id;
          low = middle + 1;
        } else high = middle - 1;
      }
      setSelected(active);
    };
    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(update);
    };
    viewport.addEventListener("scroll", schedule, { passive: true });
    const resize = () => {
      viewport.style.setProperty(
        "--gallery-height",
        `${viewport.clientHeight}px`,
      );
      schedule();
    };
    const observer = new ResizeObserver(resize);
    observer.observe(viewport);
    for (const section of sectionRefs.current.values())
      observer.observe(section);
    resize();
    return () => {
      viewport.removeEventListener("scroll", schedule);
      observer.disconnect();
      cancelAnimationFrame(frame);
    };
  }, [entries]);

  useEffect(() => {
    if (overviewRef.current) overviewRef.current.scrollTop = 0;
  }, [query, type, status]);

  // Filtered paths are temporary. Clearing filters must not turn the same
  // selected search result into a new manual expansion.
  useEffect(() => {
    if (priorSelection.current === selectedId) return;
    priorSelection.current = selectedId;
    if (!selectedId || filtered.active) return;
    setExpanded((previous) => {
      const ancestors = locationPath(selectedId, index).slice(0, -1);
      if (ancestors.every((node) => previous.has(node.id))) return previous;
      return new Set([...previous, ...ancestors.map((node) => node.id)]);
    });
  }, [selectedId, index, filtered.active]);

  const select = (id?: string) => {
    const viewport = overviewRef.current;
    const target = id ? sectionRefs.current.get(id) : undefined;
    if (viewport) {
      viewport.scrollTo({
        top: target
          ? viewport.scrollTop +
            target.getBoundingClientRect().top -
            viewport.getBoundingClientRect().top
          : 0,
        behavior: "instant",
      });
    }
    setSelected(id ?? entries[0]?.location.id);
    target?.querySelector<HTMLElement>("h2")?.focus({ preventScroll: true });
    if (isMobile) setSidebarCollapsed(true);
  };
  const toggle = (id: string) =>
    setExpanded((previous) => toggleInSet(previous, id));
  const clear = () => {
    setQuery("");
    setType(null);
    setStatus("all");
  };

  return (
    <section
      aria-label="Location browser"
      className="min-w-0 border-y border-border"
    >
      <GalleryHeader
        query={query}
        onQueryChange={setQuery}
        type={type}
        onTypeChange={setType}
        status={status}
        onStatusChange={setStatus}
        onClear={clear}
      />
      <div className="flex min-w-0 flex-col md:h-[calc(var(--app-viewport-height,100dvh)-5.25rem)] md:min-h-80 md:flex-row">
        <GallerySidebar
          locations={filtered.locations}
          query={query}
          filtering={filtered.active}
          selectedId={selectedId}
          onSelect={select}
          expandedIds={filtered.active ? visibleIndex.branchIds : expanded}
          onToggle={toggle}
          collapsed={collapsed}
          onToggleCollapse={() => setSidebarCollapsed(!collapsed)}
        />
        <div className="flex min-h-0 min-w-0 flex-1 flex-col">
          <div
            className={cn(
              ROW_GRID,
              "[scrollbar-gutter:stable] overflow-hidden border-b border-border px-3 text-xs",
            )}
          >
            <div className="flex min-w-0 flex-wrap items-center gap-1 max-md:col-span-full md:col-span-2">
              <button
                type="button"
                onClick={() => select()}
                className="min-h-11 shrink-0 hover:underline sm:min-h-7"
              >
                All locations
              </button>
              {path.length > 0 && (
                <span aria-hidden className="text-muted-foreground">
                  /
                </span>
              )}
              <LocationBreadcrumb
                segments={path.map((node) => ({
                  id: node.id,
                  name: node.name,
                  type: fieldValueOf(node.fields.type),
                }))}
                onSegmentClick={(id) => select(id)}
                className="max-sm:[&_button]:min-h-11 [@media(pointer:coarse)]:[&_button]:min-h-11"
                compact
              />
            </div>
            {["Here", "Total", "Value", "Quality"].map((label) => (
              <span
                key={label}
                className="text-2xs text-muted-foreground not-last:text-end max-md:hidden"
              >
                {label}
              </span>
            ))}
          </div>
          <section
            ref={overviewRef}
            aria-label="Location overview"
            className="relative h-[min(70dvh,48rem)] min-h-80 min-w-0 [scrollbar-gutter:stable] overflow-y-auto overscroll-contain md:h-auto md:min-h-0 md:flex-1"
          >
            {filtered.locations.length === 0 ? (
              <div className="px-3 py-6 text-xs text-muted-foreground">
                <h2 className="font-medium text-foreground">
                  No matching locations
                </h2>
                <p className="mt-1">
                  Try another name, type, or contents filter.
                </p>
              </div>
            ) : (
              <div className="pb-[var(--gallery-height,70dvh)]">
                {entries.map(({ location, depth }) => (
                  <section
                    key={location.id}
                    ref={(element) => {
                      if (element)
                        sectionRefs.current.set(location.id, element);
                      else sectionRefs.current.delete(location.id);
                    }}
                    aria-label={location.name}
                    data-current={location.id === selectedId || undefined}
                    className="border-b border-hairline-soft data-current:bg-muted"
                  >
                    <LocationOverview
                      location={location}
                      depth={depth}
                      query={query}
                    />
                  </section>
                ))}
              </div>
            )}
          </section>
        </div>
      </div>
    </section>
  );
}

function LocationContentsToggle({
  locationName,
  here,
  photosCount,
  matched,
  matchingCount,
  open,
  preview,
  onToggle,
}: {
  locationName: string;
  here: number;
  photosCount: number;
  matched: boolean;
  matchingCount: number;
  open: boolean;
  preview: string;
  onToggle: () => void;
}) {
  if (here === 0 && photosCount === 0)
    return <span className="max-md:hidden" />;
  const summaryText =
    preview ||
    (photosCount > 0 ? `${photosCount} photos` : "No matching contents");
  if (matched) {
    return (
      <div className="flex h-6 min-w-0 items-center gap-1 px-1 text-xs text-muted-foreground max-md:order-last max-md:col-span-full">
        <ChevronRightIcon
          aria-hidden
          className="size-3 shrink-0 rotate-90 transition-transform duration-(--brand-motion-fast) ease-cozy motion-reduce:transition-none"
        />
        <span className="truncate">
          {`${matchingCount} of ${here} · ${summaryText}`}
        </span>
      </div>
    );
  }
  return (
    <Button
      variant="ghost"
      size="sm"
      aria-expanded={open}
      aria-label={`${open ? "Hide" : "Show"} contents of ${locationName}`}
      onClick={onToggle}
      className="h-6 min-w-0 justify-start gap-1 px-1 text-xs font-normal text-muted-foreground max-md:order-last max-md:col-span-full"
    >
      <ChevronRightIcon
        aria-hidden
        className={cn(
          "size-3 shrink-0 transition-transform duration-(--brand-motion-fast) ease-cozy motion-reduce:transition-none",
          open && "rotate-90",
        )}
      />
      <span className="truncate">{summaryText}</span>
    </Button>
  );
}

const LocationOverview = memo(function LocationOverview({
  location,
  depth,
  query,
}: {
  location: LocationTreeNode;
  depth: number;
  query: string;
}) {
  const [showContents, setShowContents] = useState(false);
  const items = location.inventoryItems ?? [];
  const images = fieldValueOf(location.fields.images) ?? [];
  // The row's thumbnail already shows a lone photo.
  const photos = images.length > 1 ? images : [];
  const here = location.directItemCount ?? items.length;
  const total = location.totalItemCount ?? items.length;
  const valuation = fieldValueOf(location.fields.valuation);
  const totalValue = valuation
    ? knownStockValue(
        valuation.totalValuation,
        valuation.totalItemCount,
        valuation.total,
      )
    : null;
  const term = query.trim().toLocaleLowerCase();
  // `filterLocationTree` already narrowed `location.inventoryItems` to query matches
  // while preserving the unfiltered count in `directItemCount` (`here`).
  const matchingItems = items;
  const matched = Boolean(term) && matchingItems.length > 0;
  const open = showContents || matched;
  const preview = matchingItems
    .slice(0, 8)
    .map((item) => item.productName)
    .join(", ");
  return (
    <>
      <div className={cn(ROW_GRID, "min-h-8 px-3 py-0.5")}>
        <div
          className="flex min-w-0 items-center gap-2"
          style={{ paddingInlineStart: Math.min(depth, 6) * 12 }}
        >
          <span className="flex size-6 shrink-0 items-center justify-center">
            {(fieldValueOf(location.fields.displayImages)?.length ?? 0) > 0 ? (
              <LocationVisual
                location={location}
                variant="compact"
                size={24}
                showChildCount={false}
                className="rounded-chip"
              />
            ) : (
              <LocationIcon
                type={fieldValueOf(location.fields.type)}
                product={fieldValueOf(location.fields.product)}
                size={16}
                className="text-muted-foreground"
              />
            )}
          </span>
          <h2 tabIndex={-1} className="min-w-0 text-sm font-medium">
            <EntityRefLink
              entity="location"
              id={location.id}
              name={location.name}
              bare
              className="min-h-11 sm:min-h-0"
            />
          </h2>
        </div>
        <LocationContentsToggle
          locationName={location.name}
          here={here}
          photosCount={photos.length}
          matched={matched}
          matchingCount={matchingItems.length}
          open={open}
          preview={preview}
          onToggle={() => setShowContents(!showContents)}
        />
        <span className={cn(COUNT_CELL, "max-md:hidden")}>{here}</span>
        <span className={cn(COUNT_CELL, "text-foreground")}>
          <span className="text-muted-foreground md:hidden">
            {here} here ·{" "}
          </span>
          {total}
          <span className="md:sr-only"> total</span>
        </span>
        <span className={COUNT_CELL}>
          <FieldRecordValue record={location} field="valuation">
            {totalValue === null ? <NoneValue /> : formatCurrency(totalValue)}
          </FieldRecordValue>
        </span>
        <EntityQualityFact
          entity="location"
          id={location.id}
          envelope={location.fields.dataQuality}
          compact
        />
      </div>
      {open && (
        <div className="px-3 pb-2 md:ps-14">
          {photos.length > 0 && (
            <div className="flex flex-wrap gap-2 py-1">
              {photos.map((image, index) => {
                const url = publicImageUrl(image);
                return url ? (
                  <Image
                    key={image.id}
                    src={url}
                    alt={`${location.name} photo ${index + 1}`}
                    to="/images/$shortcode"
                    params={{ shortcode: image.id }}
                    size={64}
                    displayWidth={64}
                  />
                ) : (
                  <span key={image.id}>
                    {fieldEmptyLabel(image.fields.url)}
                  </span>
                );
              })}
            </div>
          )}
          {matchingItems.length > 0 ? (
            <InventoryContents items={matchingItems} />
          ) : term && here > 0 ? (
            <p className="py-1 text-xs text-muted-foreground">
              No matching contents here.
            </p>
          ) : null}
        </div>
      )}
    </>
  );
});

function InventoryContents({ items }: { items: InventoryItemForTree[] }) {
  const refs = useMemo(
    () =>
      items.map((item) => ({
        entityKind: "product" as const,
        entityId: item.productId,
      })),
    [items],
  );
  return (
    <EntityDisplayImagesProvider refs={refs}>
      <ul className="grid grid-cols-1 gap-x-4 sm:grid-cols-2 xl:grid-cols-3">
        {items.map((item) => (
          <InventoryContentsRow key={item.id} item={item} />
        ))}
      </ul>
    </EntityDisplayImagesProvider>
  );
}

function InventoryContentsRow({ item }: { item: InventoryItemForTree }) {
  const amount = fieldValueOf(item.fields.amount);
  const image = useEntityDisplayImage({
    entityKind: "product",
    entityId: item.productId,
  });
  return (
    <li className="flex min-w-0 items-center gap-2">
      {image ? (
        <Image
          src={image.url}
          alt={`Product ${item.productName}`}
          to="/products/$shortcode"
          params={{ shortcode: item.productId }}
          size={24}
          displayWidth={24}
        />
      ) : (
        <EntityIcon
          entity="inventory"
          size={14}
          className="shrink-0 text-muted-foreground"
        />
      )}
      <Link
        to="/inventory/$shortcode"
        params={{ shortcode: item.id }}
        title={item.productName}
        className="flex min-h-11 min-w-0 flex-1 items-center text-xs hover:underline sm:min-h-7"
      >
        <span className="[overflow-wrap:anywhere]">{item.productName}</span>
      </Link>
      <span className="shrink-0 text-2xs text-muted-foreground tabular-nums">
        <FieldRecordValue record={item} field="amount">
          {amount ? tryFormatAmount(amount) : <NoneValue />}
        </FieldRecordValue>
      </span>
    </li>
  );
}
