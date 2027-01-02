import type { WardrobeInput, WardrobeOut } from "@cubby/schemas/wardrobe";
import { useInfiniteQuery } from "@tanstack/react-query";
import { getRouteApi, Link } from "@tanstack/react-router";
import { cn } from "cn";
import { useEffect, useRef, useState } from "react";
import { z } from "zod";

import { browserEntityDetailLink } from "~/entity/entity-identity";
import { isSingleUnitEachAmount } from "~/entity/entity-list/record-caption";
import { recordOpeningState } from "~/entity/navigation/record-opening-state";
import { Picker } from "~/entity/picker/picker";
import { inventory } from "~/integrations/tanstack-query/generated/domains/inventory.gen";
import { formatCount, formatUnits } from "~/lib/number-format";
import { Image } from "~/ui/domain/image";
import { ApparelIcon } from "~/ui/icons/apparel.gen";
import { FilterIcon } from "~/ui/icons/filter.gen";
import { SearchIcon } from "~/ui/icons/search.gen";
import { Button } from "~/ui/primitives/button";
import { InlineLoadFailure } from "~/ui/primitives/error-display";
import {
  Popover,
  PopoverContent,
  PopoverTitle,
  PopoverTrigger,
} from "~/ui/primitives/popover";
import { FilterSidebar } from "~/ui/surfaces/filter-sidebar";

import { WardrobePhotoUpload } from "./wardrobe-photo-upload";

import "./wardrobe.css";

const route = getRouteApi("/_authenticated/wardrobe");
type Color = WardrobeInput["color"];
type Tile = WardrobeOut["items"][number];
const colorLabel = (color: Color) =>
  color === "none" ? "No color yet" : (color ?? "All");

function swatchInk(hex: string) {
  const channels = [1, 3, 5].map((offset) => {
    const unit = Number.parseInt(hex.slice(offset, offset + 2), 16) / 255;
    return unit <= 0.04045 ? unit / 12.92 : ((unit + 0.055) / 1.055) ** 2.4;
  });
  const [red = 0, green = 0, blue = 0] = channels;
  // Choose the higher WCAG contrast of black and white over this fixed swatch.
  return red * 0.2126 + green * 0.7152 + blue * 0.0722 > 0.179
    ? "#000"
    : "#fff";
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
  const [draft, setDraft] = useState(q ?? "");
  const [filtersOpen, setFiltersOpen] = useState(false);
  const loadMore = useRef<HTMLButtonElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const submitted = draft.trim();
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
  const selectColor = (next: Color) => {
    setFiltersOpen(false);
    void navigate({
      search: { color: next, q: submitted || undefined },
      resetScroll: true,
    });
  };
  const clear = () => {
    setDraft("");
    setFiltersOpen(false);
    void navigate({ search: {}, resetScroll: true });
  };

  useEffect(() => {
    setDraft(q ?? "");
  }, [q]);
  useEffect(() => {
    if (submitted === (q ?? "")) return;
    const timer = window.setTimeout(() => {
      void navigate({
        search: (previous) => ({ ...previous, q: submitted || undefined }),
        replace: true,
        resetScroll: true,
      });
    }, 250);
    return () => window.clearTimeout(timer);
  }, [navigate, q, submitted]);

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
  const colors = [
    { value: undefined, hex: null, count: result?.total ?? 0 },
    ...(result?.colors ?? []),
  ];
  const colorEntries = result?.colors ?? [];
  return (
    <div className="wardrobe-page">
      <h1 className="wardrobe-title flex items-baseline gap-2 font-semibold text-foreground-strong">
        Wardrobe
        {result && (
          <span className="text-sm font-normal text-muted-foreground tabular-nums">
            {formatCount(result.filteredTotal)}
          </span>
        )}
      </h1>
      <div className="wardrobe-actions">
        <WardrobePhotoUpload />
      </div>
      <div className="wardrobe-filters">
        <div className="wardrobe-search">
          <div className="relative min-w-0 flex-1">
            <SearchIcon
              aria-hidden
              className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted-foreground"
            />
            <input
              aria-label="Search Wardrobe"
              placeholder="Search Wardrobe"
              type="search"
              maxLength={240}
              ref={search}
              value={draft}
              onChange={(event) => setDraft(event.currentTarget.value)}
              onKeyDown={(event) => {
                if (event.key === "Escape" && draft) {
                  event.stopPropagation();
                  setDraft("");
                }
              }}
              className="h-full min-h-9 w-full rounded-control border border-input bg-sheet pr-2 pl-9 text-base text-foreground focus-visible:outline-2 focus-visible:outline-link md:text-sm"
            />
          </div>
          <Popover open={filtersOpen} onOpenChange={setFiltersOpen}>
            <PopoverTrigger
              render={
                <Button
                  variant="outline"
                  size="icon"
                  className="max-md:size-11"
                />
              }
              aria-label="Wardrobe filters"
            >
              <FilterIcon aria-hidden />
            </PopoverTrigger>
            <PopoverContent align="end">
              <PopoverTitle>Wardrobe filters</PopoverTitle>
              <Picker
                mode="choose"
                label="Primary color"
                value={color ?? "all"}
                options={colors.map(({ value }) => ({
                  value: value ?? "all",
                  label: colorLabel(value),
                }))}
                onValueChange={(selected) =>
                  selectColor(
                    colors.find(({ value }) => value === selected)?.value,
                  )
                }
              />
              <Button
                variant="outline"
                onClick={() => {
                  clear();
                  search.current?.focus();
                }}
              >
                Clear filters
              </Button>
            </PopoverContent>
          </Popover>
        </div>
        <fieldset className="wardrobe-bands" aria-label="Primary color">
          {colors.map(({ value, hex, count }) => (
            <button
              type="button"
              aria-pressed={value === color}
              aria-label={`${colorLabel(value)}, ${formatCount(count)} ${count === 1 ? "item" : "items"}`}
              className={cn(
                "wardrobe-band",
                !hex && "bg-sheet text-foreground",
              )}
              key={value ?? "all"}
              style={
                hex
                  ? { backgroundColor: hex, color: swatchInk(hex) }
                  : undefined
              }
              onClick={() => selectColor(value === color ? undefined : value)}
            >
              {colorLabel(value)}
              <span aria-hidden className={value ? "max-md:hidden" : undefined}>
                {formatCount(count)}
              </span>
            </button>
          ))}
        </fieldset>
      </div>
      <FilterSidebar
        label="Primary color"
        className="wardrobe-sidebar"
        allItem={{
          key: "all",
          label: "All colors",
          active: color === undefined,
          onSelect: () => selectColor(undefined),
          count: result ? formatCount(result.total) : "…",
          ariaLabel: `All colors, ${formatCount(result?.total ?? 0)} ${(result?.total ?? 0) === 1 ? "item" : "items"}`,
        }}
        groups={
          colorEntries.length > 0
            ? [
                {
                  key: "colors",
                  label: "Colors",
                  items: colorEntries.map(({ value, hex, count }) => ({
                    key: value,
                    label: colorLabel(value),
                    active: value === color,
                    onSelect: () =>
                      selectColor(value === color ? undefined : value),
                    leading: hex ? (
                      <span
                        aria-hidden
                        className="size-3.5 shrink-0 rounded-sm border border-hairline-soft"
                        style={{ backgroundColor: hex }}
                      />
                    ) : (
                      <span
                        aria-hidden
                        className="size-3.5 shrink-0 rounded-sm border border-dashed border-muted-foreground/50"
                      />
                    ),
                    count: formatCount(count),
                    ariaLabel: `${colorLabel(value)}, ${formatCount(count)} ${count === 1 ? "item" : "items"}`,
                  })),
                },
              ]
            : []
        }
      />
      <div className="wardrobe-results" aria-busy={query.isPending}>
        <output className="sr-only">
          {result
            ? `${formatCount(result.filteredTotal)} wardrobe results`
            : "Loading Wardrobe"}
        </output>
        {query.isPending && (
          <p className="p-4 text-sm text-muted-foreground">Loading Wardrobe…</p>
        )}
        {query.isError && !result && (
          <InlineLoadFailure
            className="p-4"
            title="Wardrobe"
            error={query.error}
            onRetry={() => void query.refetch()}
          />
        )}
        {result && items.length === 0 && (
          <div className="px-4 py-10 text-center">
            <h2 className="font-semibold">
              {result.total
                ? "No matching clothes"
                : "No clothes in your wardrobe yet"}
            </h2>
            {result.total > 0 && (
              <Button variant="outline" className="mt-3" onClick={clear}>
                Clear filters
              </Button>
            )}
          </div>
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
