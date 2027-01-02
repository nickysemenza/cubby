import {
  type GroupedSearchOut,
  type SearchableEntity,
  searchableEntities,
} from "@cubby/schemas/search";
import { cn } from "cn";
import { useEffect, useRef } from "react";

import { EntityIcon, entities } from "~/entity/entities";
import {
  useOverflowFade,
  OVERFLOW_FADE_X,
} from "~/lib/hooks/use-overflow-fade";
import { ChevronDownIcon } from "~/ui/icons/chevron-down.gen";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "~/ui/primitives/dropdown-menu";

const PINNED_SEARCH_SCOPES: readonly SearchableEntity[] = [
  "product",
  "recipe",
  "ingredient",
  "plant",
  "purchase",
  "location",
  "task",
  "expense",
];

export type SearchCounts = Pick<
  GroupedSearchOut,
  "countsByKind" | "cappedKinds"
>;
/** `capped` means there may be more, so the count reads "100+". */
export type SearchScopeCounts = ReadonlyMap<
  SearchableEntity,
  { count: number; capped: boolean }
>;

export function searchScopeCounts({
  countsByKind,
  cappedKinds,
}: SearchCounts): SearchScopeCounts {
  const counts = new Map<
    SearchableEntity,
    { count: number; capped: boolean }
  >();
  for (const kind of searchableEntities) {
    const count = countsByKind[kind];
    if (count !== undefined)
      counts.set(kind, { count, capped: cappedKinds.includes(kind) });
  }
  return counts;
}

/**
 * Compute visible scope chips: always starts with `null` ("All"), then
 * surfaces every type that matched in the current result set ordered by count,
 * then fills up to `maxVisible` with pinned types.
 */
export function buildVisibleSearchScopes({
  active,
  counts,
  maxVisible = 8,
  pinned = PINNED_SEARCH_SCOPES,
}: {
  active: SearchableEntity | null;
  counts: SearchScopeCounts | null;
  maxVisible?: number;
  pinned?: readonly SearchableEntity[];
}): {
  visible: (SearchableEntity | null)[];
  overflow: SearchableEntity[];
} {
  const pinnedIndex = new Map<SearchableEntity, number>(
    pinned.map((kind, index) => [kind, index]),
  );
  const matched = counts
    ? [...counts.entries()]
        .filter(([, { count }]) => count > 0)
        .sort(([kindA, { count: countA }], [kindB, { count: countB }]) => {
          if (countB !== countA) return countB - countA;
          const pinA = pinnedIndex.get(kindA) ?? 999;
          const pinB = pinnedIndex.get(kindB) ?? 999;
          if (pinA !== pinB) return pinA - pinB;
          return entities[kindA].pluralLabel.localeCompare(
            entities[kindB].pluralLabel,
          );
        })
        .map(([kind]) => kind)
    : [];

  const chosen: SearchableEntity[] = [];
  const seen = new Set<SearchableEntity>();
  const add = (kind: SearchableEntity) => {
    if (seen.has(kind)) return;
    seen.add(kind);
    chosen.push(kind);
  };

  for (const kind of matched) add(kind);
  if (active) add(active);
  for (const kind of pinned) {
    if (chosen.length >= maxVisible) break;
    add(kind);
  }

  const overflow = searchableEntities.filter((kind) => !seen.has(kind));
  return {
    visible: [null, ...chosen],
    overflow,
  };
}

/** Shared result-aware entity filter strip used by both Cmd+K and /search. */
export function SearchScopeStrip({
  active,
  counts,
  onSelect,
  maxVisible = 8,
  showOverflowMenu = false,
  className,
}: {
  active: SearchableEntity | null;
  counts: SearchScopeCounts | null;
  onSelect: (scope: SearchableEntity | null) => void;
  maxVisible?: number;
  showOverflowMenu?: boolean;
  className?: string;
}) {
  const scroller = useRef<HTMLDivElement>(null);
  const selected = useRef<HTMLButtonElement>(null);
  useOverflowFade(scroller);
  const { visible, overflow } = buildVisibleSearchScopes({
    active,
    counts,
    maxVisible,
  });

  // Keep the selected type in view as results reorder, without scrolling
  // the page or moving keyboard focus out of the query.
  useEffect(() => {
    const pane = scroller.current;
    const button = selected.current;
    if (!pane || !button) return;
    const reveal = () => {
      const { left, right } = button.getBoundingClientRect();
      const bounds = pane.getBoundingClientRect();
      if (left < bounds.left + 20) pane.scrollLeft += left - bounds.left - 20;
      else if (right > bounds.right - 20)
        pane.scrollLeft += right - bounds.right + 20;
    };
    reveal();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(reveal);
    observer.observe(pane);
    return () => observer.disconnect();
  }, [active, counts, maxVisible]);
  return (
    <fieldset
      aria-label="Filter search by type"
      className={cn("flex min-w-0 items-center gap-1 px-2 py-1.5", className)}
    >
      <div
        ref={scroller}
        className={cn(
          "flex min-w-0 items-center gap-1 overflow-x-auto",
          OVERFLOW_FADE_X,
        )}
      >
        {visible.map((scope) => {
          const isSelected = active === scope;
          const label = scope === null ? "All" : entities[scope].pluralLabel;
          const count = scope === null ? null : (counts?.get(scope) ?? null);
          return (
            <button
              key={scope ?? "all"}
              type="button"
              ref={isSelected ? selected : undefined}
              aria-pressed={isSelected}
              onClick={() => onSelect(scope)}
              className={cn(
                "relative inline-flex shrink-0 items-center gap-1 rounded-sm px-2 py-1 text-xs font-medium transition-colors duration-100 outline-none focus-visible:ring-2 focus-visible:ring-ring pointer-coarse:after:absolute pointer-coarse:after:inset-x-0 pointer-coarse:after:top-1/2 pointer-coarse:after:h-11 pointer-coarse:after:-translate-y-1/2 pointer-coarse:after:content-['']",
                isSelected
                  ? "bg-primary text-primary-foreground"
                  : "text-muted-foreground hover:bg-muted hover:text-foreground",
              )}
            >
              {scope !== null ? (
                <EntityIcon entity={scope} className="size-3 shrink-0" />
              ) : null}
              <span>{label}</span>
              {count && count.count > 0 ? (
                <span
                  className={cn(
                    "font-mono text-2xs tabular-nums",
                    isSelected
                      ? "text-primary-foreground/80"
                      : "text-muted-foreground",
                  )}
                >
                  {count.count}
                  {count.capped ? "+" : null}
                </span>
              ) : null}
            </button>
          );
        })}
      </div>
      {showOverflowMenu && overflow.length > 0 ? (
        <DropdownMenu>
          <DropdownMenuTrigger
            render={
              <button
                type="button"
                className="relative inline-flex shrink-0 items-center gap-1 rounded-sm px-2 py-1 text-xs font-medium text-muted-foreground outline-none hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring pointer-coarse:after:absolute pointer-coarse:after:inset-x-0 pointer-coarse:after:top-1/2 pointer-coarse:after:h-11 pointer-coarse:after:-translate-y-1/2 pointer-coarse:after:content-['']"
              >
                <span>More</span>
                <ChevronDownIcon className="size-3" />
              </button>
            }
          />
          <DropdownMenuContent align="end">
            {overflow.map((kind) => (
              <DropdownMenuItem key={kind} onClick={() => onSelect(kind)}>
                <EntityIcon entity={kind} className="size-3.5 shrink-0" />
                <span>{entities[kind].pluralLabel}</span>
              </DropdownMenuItem>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>
      ) : null}
    </fieldset>
  );
}
