import { fieldValueOf } from "@cubby/schemas/field-envelope";
import { productShortcode } from "@cubby/schemas/identifiers";
import type {
  SearchComponentPlacement,
  SearchDestination,
  SearchFoldedSibling,
  SearchHit,
  SearchInventoryPlacement,
  SearchResultGroup,
} from "@cubby/schemas/search";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { cn } from "cn";
import { type ReactNode, useCallback, useState } from "react";

import { enumFieldLabel } from "~/entity/display/enum-field-display";
import { entities } from "~/entity/entities";
import { useEntityMetadata } from "~/entity/metadata";
import {
  getSearchMatchText,
  getSearchResultRoute,
  HighlightMatch,
  SearchResultMedia,
} from "~/entity/presentation/search-utils";
import { search } from "~/integrations/tanstack-query/generated/domains/search.gen";
import { ChevronRightIcon } from "~/ui/icons/chevron-right.gen";
import { LocationIcon } from "~/ui/icons/location.gen";
import { FieldRecordValue } from "~/ui/machinery/record-value";
import { tryFormatAmount } from "~/ui/primitives/format-amount";
import { NoneValue } from "~/ui/primitives/none-value";

/**
 * One Product family as both the full search page and the command menu show
 * it: the parent's summary and its typed child rows.
 */
export type ProductSearchGroup = Extract<
  SearchResultGroup,
  { kind: "product" }
>;

interface ProductFamilyChild {
  /** Stable and unique within the family; the menu prefixes it with the family's. */
  key: string;
  /** Inventory children open the placement record, kit contents included. */
  destination: SearchDestination;
  /** Placements show a pin; kit contents and matched records their media. */
  media: SearchDestination | null;
  title: string;
  detail: ReactNode;
  /** The placement's shortcode; matched records already name theirs. */
  code: string | null;
  match: SearchHit | null;
}

export function PlacementDetail({
  placement,
}: {
  placement: SearchInventoryPlacement;
}) {
  const queryClient = useQueryClient();
  useEntityMetadata("inventory");
  const amount = fieldValueOf(placement.fields.amount);
  return (
    <>
      <FieldRecordValue record={placement} field="amount">
        {amount === null ? <NoneValue /> : tryFormatAmount(amount)}
      </FieldRecordValue>{" "}
      ·{" "}
      {enumFieldLabel(
        queryClient,
        "inventory",
        "placement",
        placement.placement,
      )}
    </>
  );
}

const productFamilyPlacementCount = (group: ProductSearchGroup) =>
  Math.max(group.placements.length, group.placementCount);

const productFamilyComponentPlacementCount = (group: ProductSearchGroup) =>
  Math.max(group.componentPlacements.length, group.componentPlacementCount);

export const productFamilyHasPlacements = (group: ProductSearchGroup) =>
  productFamilyPlacementCount(group) > 0 ||
  productFamilyComponentPlacementCount(group) > 0;

export const searchGroupHasFoldedSiblings = (
  group: Pick<SearchResultGroup, "foldedSiblings">,
): boolean => (group.foldedSiblings?.length ?? 0) > 0;

export const foldedSiblingsLabel = (
  group: Pick<SearchResultGroup, "foldedSiblings" | "foldedKind">,
): string | null => {
  const count = group.foldedSiblings?.length ?? 0;
  if (count === 0) return null;
  const kind = group.foldedKind ?? "versions";
  return `${count + 1} ${kind}`;
};

export const productFamilyHasChildren = (group: ProductSearchGroup) =>
  productFamilyHasPlacements(group) ||
  group.matchedActivity.length > 0 ||
  searchGroupHasFoldedSiblings(group);

const productFamilyRegionLabel = (group: Pick<SearchResultGroup, "primary">) =>
  `${group.primary.title} sizes, placements and matching records`;

/**
 * Lazy-load full placements and kit component placements for one Product when
 * expanded or previewed. Never fires when the Product has zero placements.
 */
export function useProductFamilyDetails(
  group: ProductSearchGroup | null,
  enabled: boolean,
): {
  placements: SearchInventoryPlacement[];
  componentPlacements: SearchComponentPlacement[];
  isLoading: boolean;
} {
  const parsedId = group ? productShortcode.safeParse(group.primary.id) : null;
  const alreadyLoaded =
    group !== null &&
    (group.placements.length > 0 || group.componentPlacements.length > 0);
  const needsFetch =
    enabled &&
    group !== null &&
    parsedId?.success === true &&
    !alreadyLoaded &&
    productFamilyHasPlacements(group);

  const query = useQuery({
    ...search.productFamily.queryOptions({
      productId: parsedId?.success ? parsedId.data : "PRD-2222",
    }),
    enabled: needsFetch,
    staleTime: 60_000,
  });

  if (!group) {
    return { placements: [], componentPlacements: [], isLoading: false };
  }
  return {
    placements: alreadyLoaded
      ? group.placements
      : (query.data?.placements ?? []),
    componentPlacements: alreadyLoaded
      ? group.componentPlacements
      : (query.data?.componentPlacements ?? []),
    isLoading: needsFetch && query.isPending,
  };
}

/**
 * Concise summary of real signal only: omits "0 placements" clutter, names up
 * to two distinct locations when placed, and summarizes matched activity.
 */
export function productFamilySummary(group: ProductSearchGroup) {
  const placements = productFamilyPlacementCount(group);
  const componentPlacements = productFamilyComponentPlacementCount(group);

  const locationPaths = [
    ...new Set([
      ...group.locationPaths,
      ...group.placements.map((placement) => placement.locationPath),
      ...group.componentPlacements.map(
        ({ placement }) => placement.locationPath,
      ),
    ]),
  ].slice(0, 2);
  const parts: string[] = [];
  if (locationPaths.length > 0) {
    parts.push(locationPaths.join("; "));
  } else if (placements > 0) {
    parts.push(
      `${placements} ${componentPlacements > 0 ? "direct " : ""}${placements === 1 ? "placement" : "placements"}`,
    );
  }
  if (componentPlacements > 0 && locationPaths.length === 0) {
    parts.push("Kit contents placed");
  }
  const activityCounts = new Map<SearchHit["entityKind"], number>();
  for (const { entityKind } of group.matchedActivity) {
    activityCounts.set(entityKind, (activityCounts.get(entityKind) ?? 0) + 1);
  }
  const kinds = [...activityCounts].sort((a, b) => b[1] - a[1]);
  for (const [kind, count] of kinds.slice(0, 2)) {
    const label =
      count === 1 ? entities[kind].label : entities[kind].pluralLabel;
    parts.push(`${count} ${label.toLocaleLowerCase()}`);
  }
  if (kinds.length > 2)
    parts.push(
      `+${kinds.slice(2).reduce((n, [, count]) => n + count, 0)} more`,
    );
  return parts.join(" · ");
}

/**
 * The family's children in display order. Accepts optional lazy-loaded
 * placements so expanded rows and the preview pane share one projection.
 */
export function productFamilyChildren(
  group: ProductSearchGroup,
  limit = Number.POSITIVE_INFINITY,
  loaded?: {
    placements: readonly SearchInventoryPlacement[];
    componentPlacements: readonly SearchComponentPlacement[];
  },
) {
  const allPlacements =
    loaded && loaded.placements.length > 0
      ? loaded.placements
      : group.placements;
  const allComponentPlacements =
    loaded && loaded.componentPlacements.length > 0
      ? loaded.componentPlacements
      : group.componentPlacements;
  const placements = allPlacements.slice(0, limit);
  const componentPlacements = allComponentPlacements.slice(
    0,
    Math.max(0, limit - placements.length),
  );
  const activity = group.matchedActivity.slice(0, limit);
  const children: ProductFamilyChild[] = [
    ...placements.map((placement) => ({
      key: `placement-${placement.id}`,
      destination: {
        id: placement.id,
        entityKind: "inventory" as const,
        title: group.primary.title,
        subtitle: placement.locationPath,
        facts: [placement.locationPath],
        typeHint: group.primary.typeHint,
        imageUrl: group.primary.imageUrl,
      },
      media: null,
      title: placement.locationPath,
      detail: <PlacementDetail placement={placement} />,
      code: placement.id,
      match: null,
    })),
    ...componentPlacements.map(
      ({ component, componentQuantity, placement }) => ({
        key: `component-placement-${component.id}-${placement.id}`,
        destination: {
          ...component,
          id: placement.id,
          entityKind: "inventory" as const,
          subtitle: placement.locationPath,
          facts: [placement.locationPath],
        },
        media: component,
        title: component.title,
        detail: (
          <>
            {componentQuantity > 1
              ? `${componentQuantity}× kit content`
              : "Kit content"}{" "}
            · {placement.locationPath} ·{" "}
            <PlacementDetail placement={placement} />
          </>
        ),
        code: placement.id,
        match: null,
      }),
    ),
    ...activity.map((item) => ({
      key: `activity-${item.entityKind}-${item.id}`,
      destination: item,
      media: item,
      title: item.title,
      detail: `${entities[item.entityKind].label} · ${item.id}`,
      code: null,
      match: item,
    })),
  ];
  const shown =
    placements.length + componentPlacements.length + activity.length;
  const total =
    allPlacements.length +
    allComponentPlacements.length +
    group.matchedActivity.length;
  return { children, hiddenCount: Math.max(0, total - shown) };
}

/** A child row's interior; the caller supplies the interactive element. */
export function ProductFamilyChildContent({
  child,
}: {
  child: ProductFamilyChild;
}) {
  return (
    <>
      {child.media ? (
        <SearchResultMedia item={child.media} />
      ) : (
        <span className="inline-flex size-8 shrink-0 items-center justify-center rounded-sm bg-muted text-muted-foreground">
          <LocationIcon className="size-4 shrink-0" />
        </span>
      )}
      <span className="min-w-0 flex-1">
        <span className="block truncate text-xs font-medium">
          {child.title}
        </span>
        <span className="block truncate text-2xs text-muted-foreground">
          {child.detail}
        </span>
      </span>
      {child.code ? (
        <span className="font-mono text-2xs text-muted-foreground tabular-nums">
          {child.code}
        </span>
      ) : child.match ? (
        <span className="max-w-36 truncate text-2xs text-muted-foreground">
          {getSearchMatchText(child.match)}
        </span>
      ) : null}
    </>
  );
}

/** Keeps a result scrolled into view clear of the sticky header and tab bar. */
export const SEARCH_RESULT_SCROLL_MARGIN =
  "scroll-mt-[calc(var(--app-chrome-top)+6.75rem)] scroll-mb-20";

export function FoldedSiblingRowContent({
  sibling,
  queryTerms,
  compact = false,
}: {
  sibling: SearchFoldedSibling;
  queryTerms?: readonly string[];
  compact?: boolean;
}) {
  const factText = sibling.factSummary;
  return (
    <>
      <SearchResultMedia item={sibling.primary} />
      <span className="min-w-0 flex-1">
        <span
          className={cn(
            "block truncate font-medium text-foreground",
            !compact && "text-xs",
          )}
        >
          {queryTerms ? (
            <HighlightMatch text={sibling.primary.title} terms={queryTerms} />
          ) : (
            sibling.primary.title
          )}
        </span>
        {factText ? (
          <span className="block truncate text-2xs text-muted-foreground">
            {factText}
          </span>
        ) : null}
      </span>
      <span
        className={cn(
          "font-mono text-2xs text-muted-foreground tabular-nums",
          !compact && "shrink-0",
        )}
      >
        {sibling.primary.id}
      </span>
    </>
  );
}

export function FoldedSiblingLinks({
  siblings,
  queryTerms,
  selectedId,
  onSelect,
  onOpen,
}: {
  siblings: readonly SearchFoldedSibling[];
  queryTerms: readonly string[];
  selectedId: string | undefined;
  onSelect: (id: string) => void;
  onOpen: (id: string) => void;
}) {
  if (siblings.length === 0) return null;
  return (
    <>
      {siblings.map((sibling) => {
        const selected = sibling.primary.id === selectedId;
        return (
          <Link
            key={`sibling-${sibling.primary.id}`}
            {...getSearchResultRoute(sibling.primary)}
            data-search-result={sibling.primary.id}
            aria-current={selected || undefined}
            onFocus={() => onSelect(sibling.primary.id)}
            onClick={() => onOpen(sibling.primary.id)}
            className={cn(
              "flex min-h-11 items-center gap-3 px-5 py-1.5",
              SEARCH_RESULT_SCROLL_MARGIN,
              selected ? "bg-accent/70" : "hover:bg-muted/60",
            )}
          >
            <FoldedSiblingRowContent
              sibling={sibling}
              queryTerms={queryTerms}
            />
          </Link>
        );
      })}
    </>
  );
}

export function ProductFamilyRegion({
  id,
  group,
  className,
  children,
}: {
  id: string;
  group: Pick<SearchResultGroup, "primary">;
  className?: string;
  children: ReactNode;
}) {
  return (
    <fieldset
      id={id}
      aria-label={productFamilyRegionLabel(group)}
      className={cn("border-border bg-muted/25 py-1", className)}
    >
      {children}
    </fieldset>
  );
}

/** Which families are open, by group key. `toggle(key, next)` forces a state. */
export function useExpandedFamilies() {
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const toggle = useCallback(
    (key: string, next?: boolean) =>
      setExpanded((current) => {
        const updated = new Set(current);
        if (next ?? !updated.has(key)) updated.add(key);
        else updated.delete(key);
        return updated;
      }),
    [],
  );
  return {
    isExpanded: (key: string) => expanded.has(key),
    toggle,
  };
}

/** The pointer disclosure beside a family's parent row. */
export function ProductFamilyToggle({
  group,
  expanded,
  regionId,
  onToggle,
  className,
}: {
  group: Pick<SearchResultGroup, "primary">;
  expanded: boolean;
  regionId: string;
  onToggle: () => void;
  className?: string;
}) {
  return (
    <button
      type="button"
      aria-label={`${expanded ? "Collapse" : "Expand"} ${productFamilyRegionLabel(group)}`}
      aria-expanded={expanded}
      aria-controls={regionId}
      onClick={onToggle}
      className={cn(
        "flex shrink-0 items-center justify-center rounded-sm text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline-2 focus-visible:outline-primary",
        className,
      )}
    >
      <ChevronRightIcon
        className={cn(
          "size-4 transition-transform duration-150 motion-reduce:transition-none",
          expanded && "rotate-90",
        )}
      />
    </button>
  );
}
