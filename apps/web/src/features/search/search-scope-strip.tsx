import {
  type SearchableEntity,
  searchableEntities,
} from "@cubby/schemas/search";
import { CaretDownIcon } from "@phosphor-icons/react/dist/csr/CaretDown";
import { cn } from "cn";
import { useRef } from "react";

import { EntityIcon, entities } from "~/entity/entities";
import {
  useOverflowFade,
  OVERFLOW_FADE_X,
} from "~/lib/hooks/use-overflow-fade";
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

export function searchScopeCounts(
  countsByKind: Record<string, number>,
): Map<SearchableEntity, number> {
  const counts = new Map<SearchableEntity, number>();
  for (const kind of searchableEntities) {
    const count = countsByKind[kind];
    if (count !== undefined) counts.set(kind, count);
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
  counts: ReadonlyMap<SearchableEntity, number> | null;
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
        .filter(([, count]) => count > 0)
        .sort(([kindA, countA], [kindB, countB]) => {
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
  counts: ReadonlyMap<SearchableEntity, number> | null;
  onSelect: (scope: SearchableEntity | null) => void;
  maxVisible?: number;
  showOverflowMenu?: boolean;
  className?: string;
}) {
  const scroller = useRef<HTMLFieldSetElement>(null);
  useOverflowFade(scroller);
  const { visible, overflow } = buildVisibleSearchScopes({
    active,
    counts,
    maxVisible,
  });

  return (
    <fieldset
      ref={scroller}
      aria-label="Filter search by type"
      className={cn(
        "flex min-w-0 items-center gap-1 overflow-x-auto px-2 py-1.5",
        OVERFLOW_FADE_X,
        className,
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
            aria-pressed={isSelected}
            onClick={() => onSelect(scope)}
            className={cn(
              "inline-flex shrink-0 items-center gap-1 rounded-sm px-2 py-1 text-xs font-medium transition-colors duration-100",
              isSelected
                ? "bg-primary text-primary-foreground"
                : "text-muted-foreground hover:bg-muted hover:text-foreground",
            )}
          >
            {scope !== null ? (
              <EntityIcon entity={scope} className="size-3 shrink-0" />
            ) : null}
            <span>{label}</span>
            {count !== null && count > 0 ? (
              <span
                className={cn(
                  "font-mono text-2xs tabular-nums",
                  isSelected
                    ? "text-primary-foreground/80"
                    : "text-muted-foreground",
                )}
              >
                {count}
              </span>
            ) : null}
          </button>
        );
      })}
      {showOverflowMenu && overflow.length > 0 ? (
        <DropdownMenu>
          <DropdownMenuTrigger
            render={
              <button
                type="button"
                className="inline-flex shrink-0 items-center gap-1 rounded-sm px-2 py-1 text-xs font-medium text-muted-foreground hover:bg-muted hover:text-foreground"
              >
                <span>More</span>
                <CaretDownIcon className="size-3" />
              </button>
            }
          />
          <DropdownMenuContent align="start">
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
