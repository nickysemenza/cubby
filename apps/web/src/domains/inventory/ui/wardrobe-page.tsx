import {
  wardrobeColorFilter,
  type WardrobeInput,
  type WardrobeOut,
} from "@cubby/schemas/wardrobe";
import { useInfiniteQuery } from "@tanstack/react-query";
import { getRouteApi, Link } from "@tanstack/react-router";
import type { ColumnFiltersState } from "@tanstack/react-table";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { z } from "zod";

import { browserEntityDetailLink } from "~/entity/entity-identity";
import { isSingleUnitEachAmount } from "~/entity/entity-list/record-caption";
import { recordOpeningState } from "~/entity/navigation/record-opening-state";
import { inventory } from "~/integrations/tanstack-query/generated/domains/inventory.gen";
import { formatCount, formatUnits } from "~/lib/number-format";
import { FilterBar } from "~/ui/data-ink/table/filter-bar";
import {
  columnFiltersToStringMap,
  type FilterBarField,
  filterStateToBarFilters,
  stringRecordToColumnFilters,
} from "~/ui/data-ink/table/filter-bar-core";
import { useFilterBarDraft } from "~/ui/data-ink/table/use-filter-bar-draft";
import { Image } from "~/ui/domain/image";
import { ApparelIcon } from "~/ui/icons/apparel.gen";
import { Button } from "~/ui/primitives/button";
import { EmptyState } from "~/ui/primitives/empty-state";
import { InlineLoadFailure } from "~/ui/primitives/error-display";
import { LoadingLine } from "~/ui/primitives/loading-line";

import { WardrobeOutfitsPanel } from "./wardrobe-outfits-panel";
import {
  useWardrobePhotoUpload,
  WardrobePhotoUploadButton,
  WardrobePhotoUploadFeedback,
} from "./wardrobe-photo-upload";

import "./wardrobe.css";

const route = getRouteApi("/_authenticated/wardrobe");
type Color = WardrobeInput["color"];
type Tile = WardrobeOut["items"][number];
const colorLabel = (color: Color) =>
  color === "none" ? "No color yet" : (color ?? "All");

function emptyFilterHeading(color: Color, q: string | undefined): string {
  const searchSuffix = q ? ` matching “${q}”` : "";
  if (color === "none") return `No clothes without a color${searchSuffix}`;
  if (color)
    return `No ${colorLabel(color).toLowerCase()} clothes${searchSuffix}`;
  if (q) return `No clothes${searchSuffix}`;
  return "No matching clothes";
}

function WardrobeTile({ item }: { item: Tile }) {
  const caption = [item.size, item.place].filter(Boolean).join(" · ");
  const quantity =
    !isSingleUnitEachAmount({ value: item.quantity, unit: item.unit }) &&
    `${formatUnits(item.quantity)} ${item.unit === "each" ? "pieces" : item.unit}`;
  const fallback = (
    <span className="flex size-full flex-col items-center justify-center gap-1 bg-well px-1 text-center text-xs text-foreground">
      <ApparelIcon aria-hidden className="size-5" />
      No photo
    </span>
  );
  return (
    <li className="min-w-0">
      <Link
        {...browserEntityDetailLink("inventory", item.id)}
        state={recordOpeningState(item.id, {
          title: item.name,
          image: item.photoUrl ? { url: item.photoUrl } : null,
          context: caption,
        })}
        className="wardrobe-tile block min-w-0 text-foreground focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-link"
      >
        <span className="block aspect-square overflow-hidden bg-[var(--orchard-image-well)]">
          {item.photoUrl ? (
            <Image
              alt=""
              src={item.photoUrl}
              displayWidth={192}
              preview={false}
              fallback={fallback}
              loadingFallback={<span className="block size-full" />}
              className="size-full"
            />
          ) : (
            fallback
          )}
        </span>
        <span className="block px-0.5 pt-1.5 font-semibold text-foreground-strong">
          {item.name}
        </span>
        <span className="block px-0.5 text-muted-foreground">{caption}</span>
        {quantity && (
          <span className="block px-0.5 text-muted-foreground">{quantity}</span>
        )}
        <span className="sr-only">{item.color ?? "No color yet"}</span>
      </Link>
    </li>
  );
}

export function WardrobePage() {
  const { q, color } = route.useSearch();
  const navigate = route.useNavigate();
  const [showOutfits, setShowOutfits] = useState(false);
  const upload = useWardrobePhotoUpload();
  const loadMore = useRef<HTMLButtonElement>(null);
  const pageOptions = {
    pageParamSchema: z.string().nullable(),
    initialPageParam: null as string | null,
    page: (input: { q?: string; color?: Color }, cursor: string | null) =>
      cursor ? { ...input, cursor } : input,
    getNextPageParam: (lastPage: { nextCursor: string | null }) =>
      lastPage.nextCursor ?? undefined,
  };
  const query = useInfiniteQuery(
    inventory.wardrobe.infiniteQueryOptions({ q, color }, pageOptions),
  );
  const result = query.data?.pages[0];
  const items = query.data?.pages.flatMap((page) => page.items) ?? [];
  const missing = items.findIndex((item) => item.color === null);

  const colorEntries = result?.colors;
  const total = result?.total;
  const fields = useMemo<FilterBarField[]>(
    () => [
      {
        key: "q",
        label: "Wardrobe",
        type: "text",
        valueType: "text",
        placeholder: "Search Wardrobe",
      },
      {
        key: "color",
        label: "Color",
        type: "select",
        valueType: "enum",
        shelf: "swatches",
        shelfLabel: "Primary color",
        allOption: {
          label: "All colors",
          count: total !== undefined ? formatCount(total) : "…",
          ariaLabel: `All colors, ${formatCount(total ?? 0)} ${(total ?? 0) === 1 ? "item" : "items"}`,
        },
        options: (colorEntries ?? []).map(({ value, hex, count }) => ({
          value,
          label: colorLabel(value),
          color: hex ?? undefined,
          swatch: hex ? undefined : "none",
          hint: formatCount(count),
        })),
      },
    ],
    [colorEntries, total],
  );

  const externalFilters = useMemo(
    () =>
      filterStateToBarFilters(
        stringRecordToColumnFilters({ q, color }),
        fields,
      ),
    [color, fields, q],
  );

  const commit = useCallback(
    (columnFilters: ColumnFiltersState) => {
      const byId = columnFiltersToStringMap(columnFilters);
      const rawQ = byId.get("q");
      const nextQ = rawQ ? rawQ.trim().slice(0, 240) || undefined : undefined;
      const parsedColor = wardrobeColorFilter.safeParse(byId.get("color"));
      const nextColor = parsedColor.success ? parsedColor.data : undefined;
      const onlySearchChanged = nextColor === color && nextQ !== q;
      void navigate({
        search: { color: nextColor, q: nextQ },
        replace: onlySearchChanged,
        resetScroll: true,
      });
    },
    [color, navigate, q],
  );

  const { draftFilters, handleChange } = useFilterBarDraft({
    externalFilters,
    fields,
    commit,
  });

  const clear = () => {
    handleChange([]);
  };

  const { fetchNextPage, hasNextPage, isFetchNextPageError, isFetching } =
    query;
  useEffect(() => {
    const target = loadMore.current;
    if (!target || !hasNextPage || isFetching || isFetchNextPageError) return;
    const observer = new IntersectionObserver(
      ([entry]) => {
        if (entry?.isIntersecting) void fetchNextPage();
      },
      { rootMargin: "160px" },
    );
    observer.observe(target);
    return () => observer.disconnect();
  }, [fetchNextPage, hasNextPage, isFetching, isFetchNextPageError]);

  const list = (tiles: Tile[], label: string) => (
    <ul aria-label={label} className="wardrobe-grid">
      {tiles.map((item) => (
        <WardrobeTile item={item} key={item.id} />
      ))}
    </ul>
  );

  return (
    <div className="wardrobe-page">
      {upload.fileInput}
      <header className="flex items-center justify-between gap-3 px-3 py-2.5 md:px-5">
        <h1 className="flex items-baseline gap-2 text-xl font-semibold text-foreground-strong md:text-lg">
          Wardrobe
          {result && (
            <span className="text-sm font-normal text-muted-foreground tabular-nums">
              {formatCount(result.filteredTotal)}
            </span>
          )}
        </h1>
        <div className="flex min-w-0 shrink-0 items-center gap-2">
          <Button
            type="button"
            variant={showOutfits ? "secondary" : "outline"}
            size="sm"
            aria-expanded={showOutfits}
            onClick={() => setShowOutfits((open) => !open)}
          >
            {showOutfits ? "Hide outfits" : "Outfits"}
          </Button>
          <WardrobePhotoUploadButton
            loading={upload.loading}
            onClick={upload.openPicker}
          />
        </div>
      </header>
      <WardrobePhotoUploadFeedback
        error={upload.error}
        loading={upload.loading}
        run={upload.run}
        onRetry={upload.retry}
      />
      <div className="border-y border-border px-3 py-2 md:px-5">
        <FilterBar
          fields={fields}
          filters={draftFilters}
          onChange={handleChange}
          searchKey="q"
          defaultShelfOpen
          shelfCollapsible
        />
      </div>
      {showOutfits && <WardrobeOutfitsPanel photoColor={color} />}
      <div className="wardrobe-results" aria-busy={query.isPending}>
        <output className="sr-only">
          {result
            ? `${formatCount(result.filteredTotal)} wardrobe results`
            : "Loading Wardrobe"}
        </output>
        {query.isPending && (
          <LoadingLine className="p-4" label="Loading Wardrobe…" />
        )}
        {query.isError && !result && (
          <InlineLoadFailure
            className="p-4"
            title="Wardrobe"
            error={query.error}
            isRetrying={query.isFetching}
            onRetry={() => void query.refetch()}
          />
        )}
        {result && items.length === 0 && (
          <EmptyState
            size="page"
            icon={ApparelIcon}
            action={
              result.total > 0 ? (
                <Button variant="outline" onClick={clear}>
                  Clear filters
                </Button>
              ) : (
                <Button onClick={upload.openPicker} disabled={upload.loading}>
                  Add photos
                </Button>
              )
            }
          >
            {result.total
              ? emptyFilterHeading(color, q)
              : "No clothes in your wardrobe yet"}
          </EmptyState>
        )}
        {items.length > 0 &&
          missing !== 0 &&
          list(missing < 0 ? items : items.slice(0, missing), "Wardrobe items")}
        {missing >= 0 && (
          <section aria-labelledby="wardrobe-missing-color">
            <h2
              id="wardrobe-missing-color"
              className="mt-4 border-t border-border py-2 font-semibold"
            >
              No color yet
            </h2>
            {list(items.slice(missing), "Items with no color")}
          </section>
        )}
        {hasNextPage && (
          <div className="flex justify-center py-4">
            <Button
              ref={loadMore}
              variant="outline"
              disabled={query.isFetchingNextPage}
              onClick={() => void fetchNextPage()}
            >
              {query.isFetchingNextPage
                ? "Loading more…"
                : isFetchNextPageError
                  ? "Retry loading more"
                  : "Load more"}
            </Button>
          </div>
        )}
      </div>
    </div>
  );
}
