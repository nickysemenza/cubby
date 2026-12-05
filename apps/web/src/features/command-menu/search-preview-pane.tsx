import type {
  SearchDestination,
  SearchResultGroup,
} from "@cubby/schemas/search";
import { ArrowRightIcon } from "@phosphor-icons/react/dist/csr/ArrowRight";
import { CheckIcon } from "@phosphor-icons/react/dist/csr/Check";
import { CopyIcon } from "@phosphor-icons/react/dist/csr/Copy";
import { MapPinIcon } from "@phosphor-icons/react/dist/csr/MapPin";
import { useCommandState } from "cmdk";
import { useEffect, useMemo, useState } from "react";

import { EntityIcon, entities } from "~/entity/entities";
import { SearchPreviewFacts } from "~/entity/presentation/search-facts";
import {
  formatSearchContextText,
  getSearchMatchText,
  MatchSnippet,
  SearchResultMedia,
  searchHitContext,
} from "~/entity/presentation/search-utils";
import {
  PlacementDetail,
  productFamilyHasPlacements,
  type ProductSearchGroup,
  useProductFamilyDetails,
} from "~/features/search/product-family";
import { copyText } from "~/lib/clipboard";
import { Button } from "~/ui/primitives/button";
import { Kbd } from "~/ui/primitives/kbd";
import { Skeleton } from "~/ui/primitives/skeleton";

const PREVIEW_DWELL_MS = 180;

export function searchGroupItemValue(group: SearchResultGroup): string {
  return group.kind === "product"
    ? `product-${group.primary.id}`
    : `${group.primary.entityKind}-${group.primary.id}`;
}

/**
 * Live inspector preview for the currently highlighted search result in the
 * command palette. Updates synchronously from the SearchDocument payload and
 * lazy-loads Product placements only after a short dwell.
 */
export function CommandSearchPreviewPane({
  results,
  onSelect,
}: {
  results: readonly SearchResultGroup[] | undefined;
  onSelect: (item: SearchDestination) => void;
}) {
  const selectedValue = useCommandState((state) => state.value);
  const [copiedId, setCopiedId] = useState<string | null>(null);

  const activeGroup = useMemo(() => {
    if (!results || results.length === 0) return null;
    return (
      results.find((group) => searchGroupItemValue(group) === selectedValue) ??
      results[0] ??
      null
    );
  }, [results, selectedValue]);

  const activeProduct: ProductSearchGroup | null =
    activeGroup?.kind === "product" ? activeGroup : null;
  const activeKey = activeGroup?.key ?? null;

  // Dwell before fetching full placements so arrowing through results fires no
  // speculative database queries.
  const [dwellKey, setDwellKey] = useState<string | null>(null);
  useEffect(() => {
    setDwellKey(null);
    if (!activeProduct || !productFamilyHasPlacements(activeProduct)) return;
    const timer = setTimeout(
      () => setDwellKey(activeProduct.key),
      PREVIEW_DWELL_MS,
    );
    return () => clearTimeout(timer);
  }, [activeProduct]);

  const family = useProductFamilyDetails(
    activeProduct,
    activeProduct !== null && dwellKey === activeProduct.key,
  );

  useEffect(() => {
    setCopiedId(null);
  }, [activeKey]);

  if (!activeGroup) {
    return (
      <aside
        aria-label="Result preview"
        className="hidden flex-col items-center justify-center border-l border-border bg-muted/15 p-6 text-center text-xs text-muted-foreground md:flex"
      >
        Select a result to inspect its details.
      </aside>
    );
  }

  const primary = activeGroup.primary;
  const matchHit =
    activeGroup.kind === "product"
      ? activeGroup.bestMatch
      : activeGroup.primary;
  const entityMeta = entities[primary.entityKind];
  const rawContext = searchHitContext(primary);
  const contextText = rawContext ? formatSearchContextText(rawContext) : null;
  const showMatchCallout =
    Boolean(matchHit.matchSnippet) ||
    matchHit.matchField !== "title" ||
    matchHit.matchKind === "fuzzy";

  const handleCopyCode = () => {
    void copyText(primary.id).then((copied) => {
      if (!copied) return;
      setCopiedId(primary.id);
      setTimeout(() => {
        setCopiedId((current) => (current === primary.id ? null : current));
      }, 1500);
    });
  };

  return (
    <aside
      aria-label={`${primary.title} preview`}
      className="hidden max-h-[26rem] flex-col border-l border-border bg-muted/15 md:flex"
    >
      <div className="flex-1 space-y-4 overflow-y-auto overscroll-contain p-4">
        <div className="flex items-start gap-3">
          <SearchResultMedia item={primary} variant="list" />
          <div className="min-w-0 flex-1 space-y-1">
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="inline-flex items-center gap-1 rounded-sm bg-muted px-1.5 py-0.5 text-2xs font-medium text-foreground">
                <EntityIcon entity={primary.entityKind} className="size-3" />
                {entityMeta.label}
              </span>
              <span className="font-mono text-2xs text-muted-foreground tabular-nums">
                {primary.id}
              </span>
            </div>
            <h3 className="text-sm font-semibold break-words text-foreground-strong">
              {primary.title}
            </h3>
            {contextText ? (
              <p className="text-xs break-words text-muted-foreground">
                {contextText}
              </p>
            ) : null}
          </div>
        </div>

        {showMatchCallout ? (
          <div className="rounded-md border border-border bg-card px-2.5 py-2 text-xs">
            <div className="text-2xs font-medium text-muted-foreground">
              {getSearchMatchText(matchHit)}
            </div>
            {matchHit.matchSnippet ? (
              <p className="mt-1 text-xs leading-relaxed text-foreground">
                <MatchSnippet snippet={matchHit.matchSnippet} />
              </p>
            ) : null}
          </div>
        ) : null}

        <SearchPreviewFacts item={primary} />

        {activeGroup.kind === "entity" && activeGroup.linkedProduct ? (
          <div className="space-y-1.5">
            <div className="eyebrow">Linked product</div>
            <button
              type="button"
              onClick={() => onSelect(activeGroup.linkedProduct!)}
              className="flex w-full items-center gap-2 rounded-md border border-border bg-card px-2.5 py-2 text-left text-xs transition-colors duration-100 hover:bg-muted/60"
            >
              <SearchResultMedia item={activeGroup.linkedProduct} />
              <span className="min-w-0 flex-1">
                <span className="block truncate font-medium text-foreground">
                  {activeGroup.linkedProduct.title}
                </span>
                <span className="block font-mono text-2xs text-muted-foreground tabular-nums">
                  {activeGroup.linkedProduct.id}
                </span>
              </span>
              <ArrowRightIcon className="size-3.5 shrink-0 text-muted-foreground" />
            </button>
          </div>
        ) : null}

        {activeGroup.kind === "product" ? (
          <div className="space-y-3">
            <div className="space-y-1.5">
              <div className="eyebrow">Inventory</div>
              {!productFamilyHasPlacements(activeGroup) ? (
                <p className="text-xs text-muted-foreground">
                  Not placed in inventory
                </p>
              ) : family.isLoading ? (
                <div className="space-y-1.5">
                  <Skeleton className="h-8 w-full" />
                </div>
              ) : family.placements.length > 0 ||
                family.componentPlacements.length > 0 ? (
                <div className="space-y-1">
                  {family.placements.map((placement) => (
                    <button
                      key={placement.id}
                      type="button"
                      onClick={() =>
                        onSelect({
                          id: placement.id,
                          entityKind: "inventory",
                          title: primary.title,
                          subtitle: placement.locationPath,
                          facts: [placement.locationPath],
                          typeHint: primary.typeHint,
                          imageUrl: primary.imageUrl,
                        })
                      }
                      className="flex w-full items-center gap-2 rounded-md border border-border bg-card px-2 py-1.5 text-left text-xs transition-colors duration-100 hover:bg-muted/60"
                    >
                      <MapPinIcon className="size-3.5 shrink-0 text-muted-foreground" />
                      <span className="min-w-0 flex-1">
                        <span className="block truncate font-medium text-foreground">
                          {placement.locationPath}
                        </span>
                        <span className="block truncate text-2xs text-muted-foreground">
                          <PlacementDetail placement={placement} />
                        </span>
                      </span>
                      <span className="font-mono text-2xs text-muted-foreground tabular-nums">
                        {placement.id}
                      </span>
                    </button>
                  ))}
                  {family.componentPlacements.map(
                    ({ component, componentQuantity, placement }) => (
                      <button
                        key={`${component.id}-${placement.id}`}
                        type="button"
                        onClick={() =>
                          onSelect({
                            ...component,
                            id: placement.id,
                            entityKind: "inventory",
                            subtitle: placement.locationPath,
                            facts: [placement.locationPath],
                          })
                        }
                        className="flex w-full items-center gap-2 rounded-md border border-border bg-card px-2 py-1.5 text-left text-xs transition-colors duration-100 hover:bg-muted/60"
                      >
                        <SearchResultMedia item={component} />
                        <span className="min-w-0 flex-1">
                          <span className="block truncate font-medium text-foreground">
                            {component.title}
                          </span>
                          <span className="block truncate text-2xs text-muted-foreground">
                            {componentQuantity > 1
                              ? `${componentQuantity}× kit · `
                              : "Kit · "}
                            {placement.locationPath}
                          </span>
                        </span>
                        <span className="font-mono text-2xs text-muted-foreground tabular-nums">
                          {placement.id}
                        </span>
                      </button>
                    ),
                  )}
                </div>
              ) : activeGroup.locationPaths.length > 0 ? (
                <p className="text-xs text-foreground">
                  {activeGroup.locationPaths.join("; ")}
                </p>
              ) : null}
            </div>

            {activeGroup.matchedActivity.length > 0 ? (
              <div className="space-y-1.5">
                <div className="eyebrow">
                  Matching records ({activeGroup.matchedActivity.length})
                </div>
                <div className="space-y-1">
                  {activeGroup.matchedActivity.map((activity) => (
                    <button
                      key={`${activity.entityKind}-${activity.id}`}
                      type="button"
                      onClick={() => onSelect(activity)}
                      className="flex w-full items-center gap-2 rounded-md border border-border bg-card px-2 py-1.5 text-left text-xs transition-colors duration-100 hover:bg-muted/60"
                    >
                      <SearchResultMedia item={activity} />
                      <span className="min-w-0 flex-1">
                        <span className="block truncate font-medium text-foreground">
                          {activity.title}
                        </span>
                        <span className="block truncate text-2xs text-muted-foreground">
                          {entities[activity.entityKind].label} · {activity.id}
                        </span>
                      </span>
                      <ArrowRightIcon className="size-3.5 shrink-0 text-muted-foreground" />
                    </button>
                  ))}
                </div>
              </div>
            ) : null}
          </div>
        ) : null}
      </div>

      <div className="flex items-center gap-2 border-t border-border bg-popover px-3 py-2">
        <Button
          type="button"
          size="sm"
          className="flex-1"
          onClick={() => onSelect(primary)}
        >
          Open {entityMeta.label}
          <Kbd className="ml-auto h-4 min-w-4 bg-primary-foreground/15 font-mono text-primary-foreground">
            ↵
          </Kbd>
        </Button>
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={handleCopyCode}
          aria-label={`Copy ${primary.id}`}
        >
          {copiedId === primary.id ? (
            <CheckIcon className="size-3.5 text-positive" />
          ) : (
            <CopyIcon className="size-3.5" />
          )}
          <span className="font-mono text-2xs">
            {copiedId === primary.id ? "Copied" : primary.id}
          </span>
        </Button>
      </div>
    </aside>
  );
}
