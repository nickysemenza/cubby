import type {
  SearchDestination,
  SearchResultGroup,
} from "@cubby/schemas/search";
import { cn } from "cn";
import { useCallback, useEffect, useRef, useState } from "react";

import {
  foldedSiblingFactText,
  PlacementDetail,
  productFamilyHasPlacements,
  type ProductSearchGroup,
  useProductFamilyDetails,
} from "~/domains/search/ui/product-family";
import type { EntityActionRow } from "~/entity/actions/entity-actions";
import { EntityPreviewContent } from "~/entity/components/entity-preview-content";
import { EntityIcon, entities } from "~/entity/entities";
import { SearchPreviewFacts } from "~/entity/presentation/search-facts";
import {
  formatSearchContextText,
  getSearchMatchText,
  MatchSnippet,
  SearchResultMedia,
  searchHitContext,
} from "~/entity/presentation/search-utils";
import { isHoverPreviewEntity } from "~/entity/preview/preview-entities";
import { copyText } from "~/lib/clipboard";
import { AiIcon } from "~/ui/icons/ai.gen";
import { CheckIcon } from "~/ui/icons/check.gen";
import { CopyIcon } from "~/ui/icons/copy.gen";
import { ForwardIcon } from "~/ui/icons/forward.gen";
import { LinkIcon } from "~/ui/icons/link.gen";
import { LocationIcon } from "~/ui/icons/location.gen";
import { Button } from "~/ui/primitives/button";
import { Kbd } from "~/ui/primitives/kbd";
import { Skeleton } from "~/ui/primitives/skeleton";

const PREVIEW_DWELL_MS = 180;

/**
 * Shared live inspector pane for search results across both Cmd+K and /search.
 * Renders synchronously from the SearchDocument payload and lazy-loads full
 * Product placements only after a short dwell.
 */
export function SearchInspectorPane({
  group,
  onSelect,
  variant = "command",
  className,
}: {
  group: SearchResultGroup | null;
  onSelect: (item: SearchDestination) => void;
  variant?: "command" | "page";
  className?: string;
}) {
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const activeProduct: ProductSearchGroup | null =
    group?.kind === "product" ? group : null;
  const activeKey = group?.key ?? null;

  // Dwell before fetching full detail & placements so arrowing through results
  // fires no speculative database queries.
  const [dwellKey, setDwellKey] = useState<string | null>(null);
  const [richResolvedKey, setRichResolvedKey] = useState<string | null>(null);
  useEffect(() => {
    setDwellKey(null);
    setRichResolvedKey(null);
    if (!activeKey) return;
    const timer = setTimeout(() => setDwellKey(activeKey), PREVIEW_DWELL_MS);
    return () => clearTimeout(timer);
  }, [activeKey]);

  const onRichResolved = useCallback(
    (record: EntityActionRow | undefined) => {
      if (record && activeKey) setRichResolvedKey(activeKey);
    },
    [activeKey],
  );

  const family = useProductFamilyDetails(
    activeProduct,
    activeProduct !== null &&
      productFamilyHasPlacements(activeProduct) &&
      dwellKey === activeProduct.key,
  );

  const activeKeyRef = useRef<string | null>(activeKey);
  activeKeyRef.current = activeKey;
  const copyTokenRef = useRef(0);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    copyTokenRef.current += 1;
    if (copyTimerRef.current !== null) {
      clearTimeout(copyTimerRef.current);
      copyTimerRef.current = null;
    }
    setCopiedKey(null);
    return () => {
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
    };
  }, [activeKey]);

  const shellClass =
    variant === "page"
      ? "hidden flex-col rounded-md border border-border bg-card md:flex"
      : "hidden max-h-[26rem] flex-col border-l border-border bg-muted/15 md:flex";

  if (!group) {
    return (
      <aside
        aria-label="Result preview"
        className={cn(
          shellClass,
          "items-center justify-center p-6 text-center text-xs text-muted-foreground",
          className,
        )}
      >
        Select a result to inspect its details.
      </aside>
    );
  }

  const primary = group.primary;
  const matchHit = group.kind === "product" ? group.bestMatch : group.primary;
  const entityMeta = entities[primary.entityKind];
  const rawContext = searchHitContext(primary);
  const contextText = rawContext ? formatSearchContextText(rawContext) : null;
  const isSemantic = matchHit.matchKind === "semantic";
  const showMatchCallout =
    Boolean(matchHit.matchSnippet) ||
    matchHit.matchField !== "title" ||
    matchHit.matchKind === "fuzzy" ||
    isSemantic;
  const hasPlacements =
    activeProduct !== null && productFamilyHasPlacements(activeProduct);

  const handleCopy = (key: string, value: string) => {
    const targetKey = activeKey;
    const token = ++copyTokenRef.current;
    void copyText(value).then((copied) => {
      if (
        !copied ||
        activeKeyRef.current !== targetKey ||
        copyTokenRef.current !== token
      ) {
        return;
      }
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current);
      }
      setCopiedKey(key);
      copyTimerRef.current = setTimeout(() => {
        if (copyTokenRef.current === token) {
          copyTimerRef.current = null;
          setCopiedKey(null);
        }
      }, 1500);
    });
  };

  return (
    <aside
      aria-label={`${primary.title} preview`}
      className={cn(shellClass, className)}
    >
      <div className="flex-1 space-y-4 overflow-y-auto overscroll-contain p-4">
        <div className="flex items-start gap-3">
          <SearchResultMedia item={primary} variant="preview" />
          <div className="min-w-0 flex-1 space-y-1">
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="inline-flex items-center gap-1 rounded-sm bg-muted px-1.5 py-0.5 text-2xs font-medium text-foreground">
                <EntityIcon entity={primary.entityKind} className="size-3" />
                {entityMeta.label}
              </span>
              {primary.typeHint && (
                <span className="rounded-sm bg-muted px-1.5 py-0.5 text-xs text-muted-foreground">
                  {formatSearchContextText(primary.typeHint)}
                </span>
              )}
              <span className="font-mono text-2xs text-muted-foreground tabular-nums">
                {primary.id}
              </span>
              {isSemantic ? (
                <span className="inline-flex items-center gap-0.5 rounded-sm bg-primary/15 px-1.5 py-0.5 text-2xs font-medium text-primary">
                  <AiIcon className="size-3" />
                  Related
                </span>
              ) : null}
              {activeProduct && !hasPlacements ? (
                <span className="rounded-sm bg-muted/70 px-1.5 py-0.5 text-2xs text-muted-foreground">
                  Not in inventory
                </span>
              ) : null}
            </div>
            <h3 className="text-sm/snug font-semibold break-words text-foreground">
              {primary.title}
            </h3>
            {contextText ? (
              <p className="text-xs break-words text-muted-foreground">
                {contextText}
              </p>
            ) : null}
          </div>
        </div>

        {activeProduct && hasPlacements && (
          <div
            className="flex flex-wrap gap-1"
            aria-label="Inventory locations"
          >
            {activeProduct.locationPaths.slice(0, 2).map((path) => (
              <span
                key={path}
                className="inline-flex max-w-full items-center gap-1 rounded-sm bg-muted px-1.5 py-0.5 text-xs"
              >
                <LocationIcon className="size-3 shrink-0" />
                <span className="truncate">{path}</span>
              </span>
            ))}
            {activeProduct.locationPaths.length > 2 && (
              <span className="text-xs text-muted-foreground">
                +{activeProduct.locationPaths.length - 2} more
              </span>
            )}
            {activeProduct.locationPaths.length === 0 && (
              <span className="text-xs text-muted-foreground">
                In inventory
              </span>
            )}
          </div>
        )}

        {showMatchCallout ? (
          <div className="rounded-sm border border-border/80 bg-background/80 px-2.5 py-2 text-xs">
            <div className="text-2xs font-medium text-muted-foreground">
              {getSearchMatchText(matchHit)}
            </div>
            {matchHit.matchSnippet ? (
              <p className="mt-1 line-clamp-3 text-xs/relaxed text-foreground">
                <MatchSnippet snippet={matchHit.matchSnippet} />
              </p>
            ) : null}
          </div>
        ) : null}

        {richResolvedKey !== activeKey ? (
          <SearchPreviewFacts item={primary} />
        ) : null}

        {dwellKey === activeKey && isHoverPreviewEntity(primary.entityKind) ? (
          <EntityPreviewContent
            key={`${primary.entityKind}:${primary.id}`}
            entity={primary.entityKind}
            id={primary.id}
            density="rich"
            showOpenAction={false}
            showIdentityHeader={false}
            excludeRelationTargets={
              activeProduct && hasPlacements ? ["inventory"] : undefined
            }
            onRecordResolved={onRichResolved}
          />
        ) : null}

        {group.foldedSiblings && group.foldedSiblings.length > 0 ? (
          <div className="space-y-1.5">
            <div className="text-2xs font-medium text-muted-foreground">
              Other matching {group.foldedKind ?? "versions"} (
              {group.foldedSiblings.length})
            </div>
            <div className="space-y-1">
              {group.foldedSiblings.map((sibling) => {
                const factText = foldedSiblingFactText(sibling);
                return (
                  <button
                    key={sibling.primary.id}
                    type="button"
                    onClick={() => onSelect(sibling.primary)}
                    className="flex w-full items-center gap-2 rounded-sm border border-border/80 bg-background/70 px-2.5 py-1.5 text-left text-xs hover:bg-accent"
                  >
                    <SearchResultMedia item={sibling.primary} />
                    <div className="min-w-0 flex-1">
                      <div className="truncate font-medium text-foreground">
                        {sibling.primary.title}
                      </div>
                      {factText ? (
                        <div className="truncate text-2xs text-muted-foreground">
                          {factText}
                        </div>
                      ) : null}
                    </div>
                    <span className="font-mono text-2xs text-muted-foreground tabular-nums">
                      {sibling.primary.id}
                    </span>
                  </button>
                );
              })}
            </div>
          </div>
        ) : null}

        {group.kind === "entity" && group.linkedProduct ? (
          <div className="space-y-1.5">
            <div className="text-2xs font-medium text-muted-foreground">
              Linked product
            </div>
            <button
              type="button"
              onClick={() => onSelect(group.linkedProduct!)}
              className="flex w-full items-center gap-2 rounded-sm border border-border bg-background/70 px-2.5 py-1.5 text-left text-xs hover:bg-accent"
            >
              <SearchResultMedia item={group.linkedProduct} />
              <span className="min-w-0 flex-1 truncate font-medium text-foreground">
                {group.linkedProduct.title}
              </span>
              <span className="font-mono text-2xs text-muted-foreground tabular-nums">
                {group.linkedProduct.id}
              </span>
            </button>
          </div>
        ) : null}

        {activeProduct ? (
          <div className="space-y-3">
            {hasPlacements ? (
              <div className="space-y-1.5">
                <div className="text-2xs font-medium text-muted-foreground">
                  Inventory
                </div>
                {family.isLoading ? (
                  <div className="space-y-1.5">
                    <Skeleton className="h-8 w-full" />
                  </div>
                ) : (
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
                        className="flex w-full items-center gap-2 rounded-sm border border-border/80 bg-background/70 px-2.5 py-1.5 text-left text-xs hover:bg-accent"
                      >
                        <LocationIcon className="size-3.5 shrink-0 text-muted-foreground" />
                        <div className="min-w-0 flex-1">
                          <div className="truncate font-medium text-foreground">
                            {placement.locationPath}
                          </div>
                          <div className="truncate text-2xs text-muted-foreground">
                            <PlacementDetail placement={placement} />
                          </div>
                        </div>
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
                          className="flex w-full items-center gap-2 rounded-sm border border-border/80 bg-background/70 px-2.5 py-1.5 text-left text-xs hover:bg-accent"
                        >
                          <SearchResultMedia item={component} />
                          <div className="min-w-0 flex-1">
                            <div className="truncate font-medium text-foreground">
                              {component.title}
                            </div>
                            <div className="truncate text-2xs text-muted-foreground">
                              {componentQuantity > 1
                                ? `${componentQuantity}× kit`
                                : "Kit"}{" "}
                              · {placement.locationPath}
                            </div>
                          </div>
                        </button>
                      ),
                    )}
                  </div>
                )}
              </div>
            ) : null}

            {activeProduct.matchedActivity.length > 0 ? (
              <div className="space-y-1.5">
                <div className="text-2xs font-medium text-muted-foreground">
                  Matching records ({activeProduct.matchedActivity.length})
                </div>
                <div className="space-y-1">
                  {activeProduct.matchedActivity.slice(0, 4).map((activity) => (
                    <button
                      key={`${activity.entityKind}-${activity.id}`}
                      type="button"
                      onClick={() => onSelect(activity)}
                      className="flex w-full items-center gap-2 rounded-sm border border-border/80 bg-background/70 px-2.5 py-1.5 text-left text-xs hover:bg-accent"
                    >
                      <SearchResultMedia item={activity} />
                      <div className="min-w-0 flex-1">
                        <div className="truncate font-medium text-foreground">
                          {activity.title}
                        </div>
                        <div className="truncate text-2xs text-muted-foreground">
                          {entities[activity.entityKind].label} · {activity.id}{" "}
                          · {activity.matchReason}
                        </div>
                        {activity.matchSnippet && (
                          <div className="line-clamp-2 text-xs text-muted-foreground">
                            <MatchSnippet snippet={activity.matchSnippet} />
                          </div>
                        )}
                      </div>
                      <ForwardIcon className="size-3.5 shrink-0 text-muted-foreground" />
                    </button>
                  ))}
                </div>
              </div>
            ) : null}
          </div>
        ) : null}
      </div>

      <div
        className={cn(
          "flex items-center gap-2 border-t border-border px-3 py-2",
          variant === "page" ? "bg-muted/20" : "bg-popover",
        )}
      >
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
          onClick={() => handleCopy("code", primary.id)}
          aria-label={`Copy ${primary.id}`}
        >
          {copiedKey === "code" ? (
            <CheckIcon className="size-3.5 text-positive" />
          ) : (
            <CopyIcon className="size-3.5" />
          )}
          <span className="font-mono text-2xs">
            {copiedKey === "code" ? "Copied" : primary.id}
          </span>
        </Button>
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={() =>
            handleCopy("link", `${window.location.origin}/${primary.id}`)
          }
          aria-label={`Copy link to ${primary.title}`}
          title="Copy link"
        >
          {copiedKey === "link" ? (
            <CheckIcon className="size-3.5 text-positive" />
          ) : (
            <LinkIcon className="size-3.5" />
          )}
        </Button>
      </div>
    </aside>
  );
}
