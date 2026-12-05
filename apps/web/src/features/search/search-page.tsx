import type {
  DocumentSearchHit,
  SearchDestination,
  SearchResultGroup,
  SearchType,
} from "@cubby/schemas/search";
import { searchableEntities } from "@cubby/schemas/search";
import { MagnifyingGlassIcon } from "@phosphor-icons/react/dist/csr/MagnifyingGlass";
import { SpinnerGapIcon } from "@phosphor-icons/react/dist/csr/SpinnerGap";
import { useDebouncedValue } from "@tanstack/react-pacer";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import { cn } from "cn";
import { uniq } from "es-toolkit";
import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";

import { entities } from "~/entity/entities";
import {
  SearchFacts,
  SearchShortcode,
} from "~/entity/presentation/search-facts";
import { search } from "~/integrations/tanstack-query/generated/domains/search.gen";
import { ErrorDisplay } from "~/ui/feedback/error-display";
import { Disclosure } from "~/ui/layout/disclosure";
import { Row } from "~/ui/layout/row";
import { Stack } from "~/ui/layout/stack";
import { Button } from "~/ui/primitives/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "~/ui/primitives/dropdown-menu";
import { Input } from "~/ui/primitives/input";
import { Skeleton } from "~/ui/primitives/skeleton";
import { Badge } from "~/ui/reui/badge";
import { Description } from "~/ui/text/description";

import {
  type EntityPreviewRowData,
  useEntityPreview,
} from "../../entity/hooks/use-entity-preview";
import {
  formatSearchContextText,
  getSearchResultRoute,
  HighlightMatch,
  MatchSnippet,
  SearchResultMedia,
  searchHitContext,
} from "../../entity/presentation/search-utils";
import {
  ProductFamilyChildContent,
  productFamilyChildren,
  productFamilyHasChildren,
  ProductFamilyRegion,
  type ProductSearchGroup,
  productFamilySummary,
  ProductFamilyToggle,
  useExpandedFamilies,
  useProductFamilyDetails,
} from "./product-family";
import { useMediaSearch } from "./use-media-search";

interface SearchPageProps {
  query?: string;
  type: SearchType;
}

interface SearchPreviewRow {
  original: SearchDestination & EntityPreviewRowData;
}

type SearchPreviewHandler = (row: SearchPreviewRow) => void;

const VISIBLE_FILTER_COUNT = 8;
const filterOptions: Array<{ value: SearchType; label: string }> = [
  { value: "all", label: "All" },
  ...searchableEntities.map((entityKind) => ({
    value: entityKind,
    label: entities[entityKind].label,
  })),
];

export function SearchPage({ query = "", type }: SearchPageProps) {
  const navigate = useNavigate();
  const { onRowClick, onRowHover, onRowHoverEnd, PreviewSheet } =
    useEntityPreview();
  const [draft, setDraft] = useState(query);
  const relatedHeadingId = useId();
  const documentsHeadingId = useId();
  const initialQuery = useRef(query);
  const didAttachInput = useRef(false);
  const inputRef = useCallback((node: HTMLInputElement | null) => {
    if (!node || didAttachInput.current) return;
    didAttachInput.current = true;
    // Focus only the first attachment of a fresh search surface. The router
    // can reattach this node when returning from detail without remounting the
    // component, and that return must not reopen the keyboard.
    if (initialQuery.current.trim().length === 0) node.focus();
  }, []);
  const [debouncedDraft] = useDebouncedValue(draft, { wait: 120 });
  const [relatedDraft] = useDebouncedValue(draft, { wait: 450 });
  const entityKinds = type === "all" ? undefined : [type];
  const primaryShouldSearch = debouncedDraft.trim().length > 0;
  const relatedShouldSearch =
    relatedDraft.trim().length > 0 && relatedDraft === draft;

  useEffect(() => setDraft(query), [query]);
  useEffect(() => {
    if (debouncedDraft === query) return;
    navigate({
      to: "/search",
      search: {
        q: debouncedDraft || undefined,
        type: type === "all" ? undefined : type,
      },
      replace: true,
    });
  }, [debouncedDraft, navigate, query, type]);

  const primary = useQuery({
    ...search.grouped.queryOptions({
      // Disabled queries still construct and validate their options.
      query: primaryShouldSearch ? debouncedDraft : "inactive-search",
      entityKinds,
      limit: 50,
    }),
    enabled: primaryShouldSearch,
    placeholderData: keepPreviousData,
    staleTime: 60_000,
  });
  const related = useQuery({
    ...search.relatedGrouped.queryOptions({
      query: relatedShouldSearch ? relatedDraft : "inactive-search",
      entityKinds,
      limit: 12,
    }),
    enabled: relatedShouldSearch,
    staleTime: 60_000,
  });
  const media = useMediaSearch(
    relatedDraft,
    relatedShouldSearch && (type === "all" || type === "image"),
    8,
  );
  // Related results belong to the current draft and arrive independently.
  const waitingForDraft = draft !== debouncedDraft;
  const hasQuery = draft.trim().length > 0;
  const primaryResults = hasQuery ? (primary.data ?? []) : [];
  const isInitialLoading =
    hasQuery &&
    primary.data === undefined &&
    (waitingForDraft || primary.isPending);
  const isRefreshing =
    hasQuery && !isInitialLoading && (waitingForDraft || primary.isFetching);
  const queryTerms = useMemo(
    () =>
      draft
        .trim()
        .split(/\s+/u)
        .filter((term) => term.length >= 2),
    [draft],
  );
  const relatedResults = useMemo(() => {
    if (relatedDraft !== draft || related.data?.status !== "ready") return [];
    const primaryRefs = new Set((primary.data ?? []).map((group) => group.key));
    return related.data.groups.filter((group) => !primaryRefs.has(group.key));
  }, [draft, primary.data, related.data, relatedDraft]);
  // Session-only; nothing here persists across reloads.
  const [recents, setRecents] = useState<string[]>([]);

  return (
    <Stack gap="md" className="container mx-auto p-1">
      <div className="sticky top-[var(--app-chrome-top)] z-20 -mx-1 space-y-1 border-b border-border bg-background px-1 pb-1">
        <div className="relative">
          <MagnifyingGlassIcon className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground" />
          <Input
            type="search"
            aria-label="Search Cubby"
            placeholder="Search products, recipes, locations..."
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter" && event.currentTarget.value.trim())
                setRecents((previous) =>
                  uniq([event.currentTarget.value.trim(), ...previous]).slice(
                    0,
                    8,
                  ),
                );
            }}
            className="min-h-11 pr-8 pl-8 text-base md:min-h-0 md:text-sm"
            ref={inputRef}
          />
          {isRefreshing && (
            <SpinnerGapIcon
              aria-hidden="true"
              className="pointer-events-none absolute top-1/2 right-2.5 size-4 -translate-y-1/2 animate-spin text-muted-foreground motion-reduce:animate-none"
            />
          )}
        </div>
        <SearchFilter
          value={type}
          onChange={(next) =>
            navigate({
              to: "/search",
              search: {
                q: draft || undefined,
                type: next === "all" ? undefined : next,
              },
            })
          }
        />
      </div>
      {hasQuery ? (
        <Stack gap="md">
          <SearchResults
            data={primaryResults}
            queryTerms={queryTerms}
            isLoading={isInitialLoading}
            isRefreshing={isRefreshing}
            error={primary.error}
            onRetry={() => void primary.refetch()}
            onPreview={onRowClick}
            onPrefetch={onRowHover}
            onPrefetchEnd={onRowHoverEnd}
          />
          {relatedResults.length > 0 && (
            <section
              aria-labelledby={relatedHeadingId}
              className="border-t-2 border-foreground pt-2"
            >
              <Row align="baseline" justify="between" className="mb-1">
                <h2
                  id={relatedHeadingId}
                  className="font-heading text-base font-bold"
                >
                  Related
                </h2>
                <span className="text-xs font-medium text-muted-foreground">
                  Meaning-based matches
                </span>
              </Row>
              <SearchResults
                data={relatedResults}
                queryTerms={queryTerms}
                isLoading={false}
                error={null}
                onRetry={() => undefined}
                onPreview={onRowClick}
                onPrefetch={onRowHover}
                onPrefetchEnd={onRowHoverEnd}
              />
            </section>
          )}
          {media.photos.length > 0 && (
            <section
              aria-label="Photos"
              className="border-t-2 border-foreground pt-2"
            >
              <h2 className="font-heading text-base font-bold">Photos</h2>
              {media.photos.map((photo) => (
                <Link
                  key={photo.id}
                  {...getSearchResultRoute(photo)}
                  className="flex min-h-11 items-center gap-3 border-b border-border px-2 py-2 hover:bg-muted/45"
                >
                  <SearchResultMedia item={photo} variant="list" />
                  <span className="truncate text-sm">{photo.title}</span>
                </Link>
              ))}
            </section>
          )}
          {media.documents.length > 0 && (
            <section
              aria-labelledby={documentsHeadingId}
              className="border-t-2 border-foreground pt-2"
            >
              <Row align="baseline" justify="between" className="mb-1">
                <h2
                  id={documentsHeadingId}
                  className="font-heading text-base font-bold"
                >
                  Documents
                </h2>
                <span className="text-xs font-medium text-muted-foreground">
                  PDF manuals & receipts
                </span>
              </Row>
              <DocumentSearchResults results={media.documents} />
            </section>
          )}
          {relatedDraft === draft ? (
            related.error ? (
              <ErrorDisplay
                error={related.error}
                title="Related matches"
                onRetry={() => void related.refetch()}
              />
            ) : related.data?.status === "unavailable" ? (
              <div>
                <Description size="xs">
                  Related matches are temporarily unavailable
                  {related.data.reason ? ` (${related.data.reason})` : ""}.
                </Description>
                {related.data.detail ? (
                  <Disclosure
                    trace
                    summary="Technical details"
                    className="text-xs text-muted-foreground"
                  >
                    <pre className="break-words whitespace-pre-wrap">
                      {related.data.detail}
                    </pre>
                  </Disclosure>
                ) : null}
              </div>
            ) : null
          ) : null}
        </Stack>
      ) : (
        <SearchLanding
          recents={recents}
          clearRecents={() => setRecents([])}
          onSelect={setDraft}
        />
      )}
      <PreviewSheet />
    </Stack>
  );
}

function SearchFilter({
  value,
  onChange,
}: {
  value: SearchType;
  onChange: (value: SearchType) => void;
}) {
  // Every type stays reachable; the row itself never overflows the page.
  const lead = filterOptions.slice(0, VISIBLE_FILTER_COUNT);
  const selectedOption = filterOptions.find((option) => option.value === value);
  const visible =
    selectedOption && !lead.includes(selectedOption)
      ? [...lead.slice(0, -1), selectedOption]
      : lead;
  const overflow = filterOptions.filter((option) => !visible.includes(option));
  return (
    <Row gap="sm" className="-mx-1 flex-wrap px-1 pb-1">
      {visible.map((option) => (
        <Badge
          key={option.value}
          variant={option.value === value ? "default" : "outline"}
          className="min-h-11 min-w-11 shrink-0 cursor-pointer px-2 py-1 text-xs md:min-h-0 md:min-w-0"
          render={
            <button
              type="button"
              aria-label={`Filter by ${option.label}`}
              onClick={() => onChange(option.value)}
            />
          }
        >
          {option.label}
        </Badge>
      ))}
      {overflow.length > 0 && (
        <DropdownMenu>
          <DropdownMenuTrigger
            render={
              <Button variant="outline" size="xs">
                More
              </Button>
            }
          />
          <DropdownMenuContent align="start">
            {overflow.map((option) => (
              <DropdownMenuItem
                key={option.value}
                onClick={() => onChange(option.value)}
              >
                {option.label}
              </DropdownMenuItem>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>
      )}
    </Row>
  );
}

function SearchResults({
  data,
  queryTerms,
  isLoading,
  isRefreshing = false,
  error,
  onRetry,
  onPreview,
  onPrefetch,
  onPrefetchEnd,
}: {
  data: SearchResultGroup[];
  queryTerms: readonly string[];
  isLoading: boolean;
  isRefreshing?: boolean;
  error: unknown;
  onRetry: () => void;
  onPreview: SearchPreviewHandler;
  onPrefetch: SearchPreviewHandler;
  onPrefetchEnd: SearchPreviewHandler;
}) {
  const families = useExpandedFamilies();
  const feedback = getSearchResultsFeedback({
    isLoading,
    error,
    resultCount: data.length,
  });
  if (feedback)
    return (
      <SearchResultsFeedback state={feedback} error={error} onRetry={onRetry} />
    );
  const reserveToggleSlot = data.some(
    (group) => group.kind === "product" && productFamilyHasChildren(group),
  );
  return (
    <div
      className={cn(
        "border-y border-border transition-opacity duration-150",
        isRefreshing && "opacity-75",
      )}
    >
      {data.map((group) =>
        group.kind === "product" ? (
          <ProductSearchRow
            key={group.key}
            expanded={families.isExpanded(group.key)}
            group={group}
            queryTerms={queryTerms}
            reserveToggleSlot={reserveToggleSlot}
            onPreview={onPreview}
            onPrefetch={onPrefetch}
            onPrefetchEnd={onPrefetchEnd}
            onToggle={() => families.toggle(group.key)}
          />
        ) : (
          <SearchRow
            key={group.key}
            group={group}
            queryTerms={queryTerms}
            reserveToggleSlot={reserveToggleSlot}
            onPreview={onPreview}
            onPrefetch={onPrefetch}
            onPrefetchEnd={onPrefetchEnd}
          />
        ),
      )}
    </div>
  );
}

function SearchRow({
  group,
  queryTerms,
  reserveToggleSlot,
  onPreview,
  onPrefetch,
  onPrefetchEnd,
}: {
  group: Extract<SearchResultGroup, { kind: "entity" }>;
  queryTerms: readonly string[];
  reserveToggleSlot: boolean;
  onPreview: SearchPreviewHandler;
  onPrefetch: SearchPreviewHandler;
  onPrefetchEnd: SearchPreviewHandler;
}) {
  const item = group.primary;
  const previewRow = { original: item };
  const rawContext = searchHitContext(item);
  const formattedContext = rawContext
    ? formatSearchContextText(rawContext)
    : null;
  const subtitleParts = [
    entities[item.entityKind].label,
    formattedContext,
  ].filter((part): part is string => Boolean(part));
  return (
    <div className="group flex items-center gap-3 border-b border-border px-2 py-2 last:border-b-0 hover:bg-muted/45">
      {reserveToggleSlot && (
        <span aria-hidden="true" className="size-7 shrink-0" />
      )}
      <SearchResultMedia item={item} variant="list" />
      <div className="min-w-0 flex-1">
        <Link
          {...getSearchResultRoute(item)}
          onPointerEnter={(event) => {
            if (event.pointerType !== "touch") onPrefetch(previewRow);
          }}
          onPointerLeave={(event) => {
            if (event.pointerType !== "touch") onPrefetchEnd(previewRow);
          }}
          onFocus={() => onPrefetch(previewRow)}
          onBlur={() => onPrefetchEnd(previewRow)}
          className="block truncate text-sm font-medium hover:text-primary"
        >
          <HighlightMatch text={item.title} terms={queryTerms} />
        </Link>
        {subtitleParts.length > 0 && (
          <span className="block truncate text-xs text-muted-foreground">
            <HighlightMatch
              text={subtitleParts.join(" · ")}
              terms={queryTerms}
            />
          </span>
        )}
        {item.matchField === "body" && item.matchSnippet && (
          <span className="mt-0.5 block truncate text-xs text-muted-foreground">
            <MatchSnippet snippet={item.matchSnippet} />
          </span>
        )}
        {group.linkedProduct && (
          <span className="block truncate text-2xs text-muted-foreground">
            Linked to {group.linkedProduct.title}
          </span>
        )}
      </div>
      <PreviewButton onClick={() => onPreview(previewRow)} />
      <SearchFacts item={item} className="hidden sm:block" />
      <SearchShortcode item={item} />
    </div>
  );
}

function PreviewButton({ onClick }: { onClick: () => void }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="shrink-0 text-xs font-medium text-muted-foreground hover:text-primary"
    >
      Preview
    </button>
  );
}

/** A product row's expanded children: every placement, kit placement, and matched record. */
function ProductFamilyLinks({
  id,
  group,
  compact = false,
}: {
  id: string;
  group: ProductSearchGroup;
  /** The phone layout: tighter inset, no match text. */
  compact?: boolean;
}) {
  const family = useProductFamilyDetails(group, true);
  const { children } = productFamilyChildren(
    group,
    Number.POSITIVE_INFINITY,
    family,
  );
  return (
    <ProductFamilyRegion id={id} group={group} className="border-t">
      {family.isLoading && (
        <div
          aria-label="Loading placements"
          className={cn("space-y-1.5 py-1.5", compact ? "px-3" : "px-5")}
        >
          <Skeleton className="h-8 w-full" />
          <Skeleton className="h-8 w-4/5" />
        </div>
      )}
      {children.map((child) => (
        <Link
          key={child.key}
          {...getSearchResultRoute(child.destination)}
          className={cn(
            "flex min-h-11 items-center gap-3 py-1.5 hover:bg-muted/60",
            compact ? "px-3" : "px-5",
          )}
        >
          <ProductFamilyChildContent child={child} showMatch={!compact} />
        </Link>
      ))}
    </ProductFamilyRegion>
  );
}

function ProductSearchRow({
  expanded,
  group,
  queryTerms,
  reserveToggleSlot,
  onPreview,
  onPrefetch,
  onPrefetchEnd,
  onToggle,
}: {
  expanded: boolean;
  group: ProductSearchGroup;
  queryTerms: readonly string[];
  reserveToggleSlot: boolean;
  onPreview: SearchPreviewHandler;
  onPrefetch: SearchPreviewHandler;
  onPrefetchEnd: SearchPreviewHandler;
  onToggle: () => void;
}) {
  const previewRow = { original: group.primary };
  const regionId = `search-family-${group.primary.id}`;
  const hasChildren = productFamilyHasChildren(group);
  const summaryParts = [
    entities.product.label,
    group.primary.facts.length > 0
      ? formatSearchContextText(group.primary.facts.join(" · "))
      : null,
    productFamilySummary(group) || null,
  ].filter((part): part is string => Boolean(part));

  return (
    <div className="border-b border-border last:border-b-0">
      <div className="group flex items-center gap-3 px-2 py-2 hover:bg-muted/45">
        {reserveToggleSlot &&
          (hasChildren ? (
            <ProductFamilyToggle
              group={group}
              expanded={expanded}
              regionId={regionId}
              onToggle={onToggle}
              className="size-7"
            />
          ) : (
            <span aria-hidden="true" className="size-7 shrink-0" />
          ))}
        <SearchResultMedia item={group.primary} variant="list" />
        <div className="min-w-0 flex-1">
          <Link
            {...getSearchResultRoute(group.primary)}
            onPointerEnter={(event) => {
              if (event.pointerType !== "touch") onPrefetch(previewRow);
            }}
            onPointerLeave={(event) => {
              if (event.pointerType !== "touch") onPrefetchEnd(previewRow);
            }}
            onFocus={() => onPrefetch(previewRow)}
            onBlur={() => onPrefetchEnd(previewRow)}
            className="block truncate text-sm font-medium hover:text-primary"
          >
            <HighlightMatch text={group.primary.title} terms={queryTerms} />
          </Link>
          {summaryParts.length > 0 && (
            <span className="block truncate text-xs text-muted-foreground">
              <HighlightMatch
                text={summaryParts.join(" · ")}
                terms={queryTerms}
              />
            </span>
          )}
          {group.bestMatch.matchField === "body" &&
            group.bestMatch.matchSnippet && (
              <span className="mt-0.5 block truncate text-xs text-muted-foreground">
                <MatchSnippet snippet={group.bestMatch.matchSnippet} />
              </span>
            )}
        </div>
        <PreviewButton onClick={() => onPreview(previewRow)} />
        <SearchFacts item={group.primary} className="hidden sm:block" />
        <SearchShortcode item={group.primary} />
      </div>
      {expanded && hasChildren && (
        <ProductFamilyLinks id={regionId} group={group} />
      )}
    </div>
  );
}

function DocumentSearchResults({
  results,
}: {
  results: readonly DocumentSearchHit[];
}) {
  return (
    <div className="divide-y divide-border rounded-md border border-border bg-card">
      {results.map((hit) => {
        const destination: SearchDestination = hit.owner
          ? {
              entityKind: hit.owner.entityKind,
              id: hit.owner.id,
              title: hit.owner.title,
              subtitle: hit.filename,
              typeHint: null,
              imageUrl: null,
              facts: [],
            }
          : {
              entityKind: "image",
              id: hit.id,
              title: hit.filename,
              subtitle: null,
              typeHint: null,
              imageUrl: null,
              facts: [],
            };
        return (
          <div
            key={hit.id}
            className="flex flex-col gap-0.5 px-2.5 py-2 hover:bg-muted/45"
          >
            <div className="flex items-baseline justify-between gap-2">
              <div className="min-w-0 flex-1 truncate">
                <Link
                  {...getSearchResultRoute(destination)}
                  className="text-sm font-medium hover:text-primary"
                >
                  {hit.filename}
                </Link>
                {hit.owner ? (
                  <span className="ml-2 text-xs text-muted-foreground">
                    on {hit.owner.title} ({hit.owner.id})
                  </span>
                ) : null}
              </div>
              <div className="flex shrink-0 items-baseline gap-2">
                <a
                  href={hit.url}
                  target="_blank"
                  rel="noreferrer"
                  className="text-xs font-medium text-muted-foreground hover:text-primary"
                >
                  Open PDF
                </a>
                <span className="font-mono text-2xs text-muted-foreground">
                  {hit.id}
                </span>
              </div>
            </div>
            <p className="line-clamp-2 text-xs text-muted-foreground">
              {hit.snippet}
            </p>
          </div>
        );
      })}
    </div>
  );
}

type SearchResultsFeedbackState = "loading" | "error" | "empty";

function getSearchResultsFeedback({
  isLoading,
  error,
  resultCount,
}: {
  isLoading: boolean;
  error: unknown;
  resultCount: number;
}): SearchResultsFeedbackState | null {
  if (isLoading) return "loading";
  if (error) return "error";
  return resultCount === 0 ? "empty" : null;
}

function SearchResultsFeedback({
  state,
  error,
  onRetry,
  mobile = false,
}: {
  state: SearchResultsFeedbackState;
  error?: unknown;
  onRetry: () => void;
  mobile?: boolean;
}) {
  if (state === "loading") {
    return (
      <output className="block space-y-1 py-2 text-xs text-muted-foreground">
        <span>Searching…</span>
        {Array.from({ length: 8 }, (_, index) => (
          <Skeleton key={index} className="h-(--table-row-height) w-full" />
        ))}
      </output>
    );
  }
  if (state === "error") {
    return (
      <div
        className={cn(
          "flex justify-center py-8",
          mobile && "min-h-32 items-center",
        )}
      >
        <ErrorDisplay error={error} title="search results" onRetry={onRetry} />
      </div>
    );
  }
  return (
    <div
      className={cn(
        "py-8 text-center text-sm text-muted-foreground",
        mobile && "flex min-h-32 items-center justify-center",
      )}
    >
      No direct matches.
    </div>
  );
}

function SearchLanding({
  recents,
  clearRecents,
  onSelect,
}: {
  recents: string[];
  clearRecents: () => void;
  onSelect: (value: string) => void;
}) {
  return (
    <Stack gap="md">
      {recents.length > 0 && (
        <Stack gap="xs">
          <Row align="center" justify="between" className="px-1">
            <span className="eyebrow font-medium">Recent</span>
            <button
              type="button"
              onClick={clearRecents}
              className="text-xs font-medium text-muted-foreground hover:text-foreground"
            >
              Clear
            </button>
          </Row>
          {recents.map((term) => (
            <Row
              as="button"
              align="center"
              gap="sm"
              key={term}
              type="button"
              onClick={() => onSelect(term)}
              className="w-full px-2 py-2 text-left text-sm hover:bg-muted"
            >
              <MagnifyingGlassIcon className="size-4 shrink-0 text-muted-foreground" />
              <span className="truncate">{term}</span>
            </Row>
          ))}
        </Stack>
      )}
      {recents.length === 0 && (
        <div className="flex h-48 flex-col items-center justify-center gap-2 text-muted-foreground">
          <MagnifyingGlassIcon className="size-8 opacity-40" />
          <span className="text-sm">Start typing to search across Cubby</span>
        </div>
      )}
    </Stack>
  );
}
