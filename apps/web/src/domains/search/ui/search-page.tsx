import type {
  DocumentSearchHit,
  groupedSearchOutSchema,
  SearchableEntity,
  SearchDestination,
  SearchResultGroup,
  SearchType,
} from "@cubby/schemas/search";
import { useQuery, type UseQueryResult } from "@tanstack/react-query";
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
import { z } from "zod";

import { OrderReadback } from "~/domains/activity/ui/order-readback";
import { entities } from "~/entity/entities";
import {
  type EntityPreviewRowData,
  useEntityPreview,
} from "~/entity/hooks/use-entity-preview";
import {
  SearchFacts,
  SearchShortcode,
} from "~/entity/presentation/search-facts";
import {
  formatSearchContextText,
  getSearchMatchSnippet,
  getSearchResultRoute,
  HighlightMatch,
  MatchSnippet,
  SearchResultMedia,
  SearchMatchOrigin,
  searchHitContext,
} from "~/entity/presentation/search-utils";
import { search } from "~/integrations/tanstack-query/generated/domains/search.gen";
import { useLocalStorage } from "~/lib/hooks/use-local-storage";
import { AiIcon } from "~/ui/icons/ai.gen";
import { CloseIcon } from "~/ui/icons/close.gen";
import { ImageIcon } from "~/ui/icons/image.gen";
import { LoadingIcon } from "~/ui/icons/loading.gen";
import { PdfIcon } from "~/ui/icons/pdf.gen";
import { SearchIcon } from "~/ui/icons/search.gen";
import { SystemIcon } from "~/ui/icons/system.gen";
import { Button } from "~/ui/primitives/button";
import { ErrorDisplay } from "~/ui/primitives/error-display";
import { splitHighlightTerms } from "~/ui/primitives/highlight-match";
import { Input } from "~/ui/primitives/input";
import { Kbd } from "~/ui/primitives/kbd";
import { Skeleton } from "~/ui/primitives/skeleton";
import { Disclosure } from "~/ui/surfaces/disclosure";
import { Row } from "~/ui/surfaces/row";
import { Stack } from "~/ui/surfaces/stack";

import {
  FoldedSiblingLinks,
  foldedSiblingsLabel,
  ProductFamilyChildContent,
  productFamilyChildren,
  productFamilyHasChildren,
  productFamilyHasPlacements,
  ProductFamilyRegion,
  type ProductSearchGroup,
  productFamilySummary,
  ProductFamilyToggle,
  SEARCH_RESULT_SCROLL_MARGIN,
  searchGroupHasFoldedSiblings,
  useExpandedFamilies,
  useProductFamilyDetails,
} from "./product-family";
import { SearchDiagnosticsBar } from "./search-diagnostics";
import { SearchInspectorPane } from "./search-inspector-pane";
import {
  findSearchSelection,
  searchRequest,
  type SearchSelection,
  useSettledQuery,
  useUnscopedCounts,
  withoutShownItems,
  withoutShownResults,
} from "./search-results";
import { type SearchCounts, SearchScopeStrip } from "./search-scope-strip";
import { SearchServiceNotice } from "./search-service-notice";
import { useMediaSearch } from "./use-media-search";
import {
  useSearchLaneTiming,
  useSearchLaneQuery,
} from "./use-search-lane-timing";
import { useSearchLocation } from "./use-search-location";

interface SearchPageProps {
  query?: string;
  type: SearchType;
  /** Shortcode of the result to land on, folded siblings included. */
  selected?: string;
}

interface SearchPreviewRow {
  original: SearchDestination & EntityPreviewRowData;
}

type SearchPreviewHandler = (row: SearchPreviewRow) => void;
type SearchMode = "all" | "related" | "photos" | "documents";
const recentSearchesSchema = z.array(z.string());
const noRecentSearches: string[] = [];
const SKELETON_ROW_KEYS = [
  "sk-1",
  "sk-2",
  "sk-3",
  "sk-4",
  "sk-5",
  "sk-6",
  "sk-7",
  "sk-8",
] as const;

function inInventory(group: SearchResultGroup) {
  return group.kind === "product"
    ? productFamilyHasPlacements(group)
    : group.primary.entityKind === "inventory";
}

function inventoryFilterOptions(
  mode: SearchMode,
  primary: SearchResultGroup[],
  related: SearchResultGroup[],
) {
  const groups = mode === "related" ? related : [...primary, ...related];
  return {
    inventoryCount: groups.filter(inInventory).length,
    hasInventoryKinds: groups.some(
      (group) =>
        group.kind === "product" || group.primary.entityKind === "inventory",
    ),
  };
}

function searchCountText(
  mode: SearchMode,
  shown: number,
  counts: SearchCounts | undefined,
  refreshing: boolean,
  photoCountNote?: string,
) {
  if (refreshing)
    return mode === "all" ? "Updating direct matches…" : "Searching…";
  if (mode === "photos" && photoCountNote) return photoCountNote;
  if (mode === "all") {
    const total = Object.values(counts?.countsByKind ?? {}).reduce(
      (sum, count) => sum + count,
      0,
    );
    if (total > shown)
      return `Showing ${shown} of ${total}${counts?.cappedKinds.length ? "+" : ""} matches`;
  }
  const noun = {
    all: ["direct match", "direct matches"],
    related: ["related match", "related matches"],
    photos: ["photo", "photos"],
    documents: ["document", "documents"],
  }[mode];
  return `${shown} ${noun[shown === 1 ? 0 : 1]}`;
}

function orderSearch(
  draft: string,
  debouncedDraft: string,
  relatedDraft: string,
  type: SearchType,
  mode: SearchMode,
) {
  const amazonOrder =
    draft === debouncedDraft &&
    type === "all" &&
    mode === "all" &&
    /^\d{3}-\d{7}-\d{7}$/u.test(draft.trim())
      ? draft.trim()
      : null;
  const relatedShouldSearch =
    !amazonOrder && relatedDraft.trim().length >= 3 && relatedDraft === draft;

  return {
    relatedShouldSearch,
    receipt: amazonOrder ? <OrderReadback amazonOrder={amazonOrder} /> : null,
  };
}

function searchInspectorVisible(hasQuery: boolean, mode: SearchMode) {
  return hasQuery && (mode === "all" || mode === "related");
}

function searchInitiallyLoading(
  hasQuery: boolean,
  waiting: boolean,
  data: unknown,
  pending: boolean,
) {
  return hasQuery && (waiting || (data === undefined && pending));
}

function searchIncomplete(
  mode: SearchMode,
  related: { error: unknown; data?: { status: string } },
  media: ReturnType<typeof useMediaSearch>,
  primaryError: unknown,
) {
  if (mode === "related")
    return Boolean(related.error) || related.data?.status === "unavailable";
  if (mode === "photos")
    return (
      Boolean(media.photosError) ||
      media.photosStatus === "unavailable" ||
      Boolean(primaryError)
    );
  if (mode === "documents")
    return (
      Boolean(media.documentsError) || media.documentsStatus === "unavailable"
    );
  return false;
}

function countIsPending(
  mode: SearchMode,
  direct: boolean,
  related: boolean,
  media: ReturnType<typeof useMediaSearch>,
  debouncing: boolean,
) {
  if (mode === "related") return related;
  if (mode === "photos") return direct || debouncing || media.photosPending;
  if (mode === "documents") return debouncing || media.documentsPending;
  return direct;
}

function mediaSearchInScope(type: SearchType, mode: SearchMode) {
  return (
    type === "all" ||
    type === "image" ||
    mode === "photos" ||
    mode === "documents"
  );
}

/** Mixed results are capped across kinds; Photos must query its own scope. */
function useDirectPhotoResults({
  draft,
  debouncedDraft,
  type,
  mode,
  primary,
  primaryResults,
  media,
}: {
  draft: string;
  debouncedDraft: string;
  type: SearchType;
  mode: SearchMode;
  primary: UseQueryResult<z.infer<typeof groupedSearchOutSchema>, Error>;
  primaryResults: SearchResultGroup[];
  media: ReturnType<typeof useMediaSearch>;
}) {
  const hasQuery = draft.trim().length > 0;
  const waiting = draft !== debouncedDraft;
  const photoLexicalEnabled =
    hasQuery && !waiting && type !== "image" && mode === "photos";
  const photoLexical = useQuery({
    ...search.grouped.queryOptions(
      searchRequest(draft, photoLexicalEnabled, "image", 50),
    ),
    enabled: photoLexicalEnabled,
    staleTime: 60_000,
  });
  // Use the direct result counts until the user opens Photos. Its rows need
  // their own scope because other entities can fill the mixed result page.
  const photoQuery = photoLexicalEnabled ? photoLexical : primary;
  const active = type === "image" || type === "all" || photoLexicalEnabled;
  const photoGroups =
    hasQuery && !waiting && active && !photoQuery.isPlaceholderData
      ? (photoQuery.data?.groups ?? [])
      : [];
  const photosFromGroups = (groups: SearchResultGroup[]) =>
    groups
      .filter((group) => group.primary.entityKind === "image")
      .map((group) => group.primary);
  const scopedPhotos = photosFromGroups(photoGroups);
  const directPhotos =
    mode === "photos" ? scopedPhotos : photosFromGroups(primaryResults);
  const suggestions = withoutShownItems(media.photos, scopedPhotos);
  const totalDirect = photoQuery.data?.countsByKind.image ?? 0;
  const photoCountNote =
    active && totalDirect > scopedPhotos.length
      ? `Showing ${scopedPhotos.length} of ${totalDirect}${photoQuery.data?.cappedKinds.includes("image") ? "+" : ""} direct photos${suggestions.length ? ` · ${suggestions.length} similar suggestions` : ""}`
      : undefined;
  return {
    directPhotos,
    similarPhotos: withoutShownItems(media.photos, directPhotos),
    photoCount: Math.max(scopedPhotos.length, totalDirect) + suggestions.length,
    photoCountNote,
    photoLoading:
      hasQuery &&
      (waiting || (active && (photoQuery.isPending || photoQuery.isFetching))),
    photoError: !waiting && active ? photoQuery.error : null,
    retryPhotos: () => void photoQuery.refetch(),
  };
}

export function SearchPage({ query = "", type, selected }: SearchPageProps) {
  const navigate = useNavigate();
  const { onRowClick, onRowHover, onRowHoverEnd, PreviewSheet } =
    useEntityPreview();
  const {
    draft,
    setDraft,
    lexical,
    selectedId,
    setSelectedId,
    rememberSelection,
  } = useSearchLocation({ query, type, selected });
  const [timingsOn, setTimingsOn] = useState(false);
  const [inventoryOnly, setInventoryOnly] = useState(false);
  const timeline = useSearchLaneTiming(draft, type);
  const [mode, setMode] = useState<SearchMode>("all");
  const relatedHeadingId = useId();
  const documentsHeadingId = useId();
  const initialQuery = useRef(query);
  const didAttachInput = useRef(false);
  const inputElementRef = useRef<HTMLInputElement | null>(null);
  const inputRef = useCallback((node: HTMLInputElement | null) => {
    inputElementRef.current = node;
    if (!node || didAttachInput.current) return;
    didAttachInput.current = true;
    // Focus only the first attachment of a fresh search surface. The router
    // can reattach this node when returning from detail without remounting the
    // component, and that return must not reopen the keyboard.
    if (initialQuery.current.trim().length === 0) node.focus();
  }, []);

  const { debounced: debouncedDraft, ready: primaryShouldSearch } = lexical;
  const { debounced: relatedDraft } = useSettledQuery(draft, 400);
  const entityKind = type === "all" ? undefined : type;
  const { relatedShouldSearch, receipt } = orderSearch(
    draft,
    debouncedDraft,
    relatedDraft,
    type,
    mode,
  );

  // Reset to "all" tab if the user clears the query.
  useEffect(() => {
    if (draft.trim().length === 0) setMode("all");
  }, [draft]);

  const { query: primary, metrics: lexicalMetrics } = useSearchLaneQuery(
    timeline,
    "lexical",
    primaryShouldSearch ? "active" : "idle",
    {
      ...search.grouped.queryOptions(
        searchRequest(draft, primaryShouldSearch, entityKind, 50),
      ),
      enabled: primaryShouldSearch,
      staleTime: 60_000,
    },
  );
  const fallbackGate =
    draft.trim().length > 0 && draft.trim().length < 3 ? "skipped" : "idle";
  const { query: related, metrics: semanticMetrics } = useSearchLaneQuery(
    timeline,
    "semantic",
    relatedShouldSearch ? "active" : fallbackGate,
    {
      ...search.relatedGrouped.queryOptions(
        searchRequest(draft, relatedShouldSearch, entityKind, 24),
      ),
      enabled: relatedShouldSearch,
      staleTime: 60_000,
    },
  );
  const mediaInScope = mediaSearchInScope(type, mode);
  const media = useMediaSearch(
    relatedDraft,
    mediaInScope && relatedShouldSearch
      ? "active"
      : mediaInScope
        ? fallbackGate
        : "skipped",
    12,
    timeline,
  );
  const laneMetrics = [
    lexicalMetrics,
    semanticMetrics,
    media.photosMetrics,
    media.documentsMetrics,
  ];

  const waitingForDraft = !lexical.settled;
  const hasQuery = draft.trim().length > 0;
  const primaryResults = useMemo(
    () => (hasQuery && !waitingForDraft ? (primary.data?.groups ?? []) : []),
    [hasQuery, waitingForDraft, primary.data],
  );
  const isInitialLoading = searchInitiallyLoading(
    hasQuery,
    waitingForDraft,
    primary.data,
    primary.isPending,
  );
  const isRefreshing =
    hasQuery && !isInitialLoading && (waitingForDraft || primary.isFetching);
  const queryTerms = useMemo(() => splitHighlightTerms(draft), [draft]);

  const relatedResults = useMemo(() => {
    if (relatedDraft !== draft || related.data?.status !== "ready") return [];
    return withoutShownResults(related.data.groups, primaryResults);
  }, [draft, primaryResults, related.data, relatedDraft]);

  const isRelatedLoading =
    hasQuery &&
    draft.trim().length >= 3 &&
    (relatedDraft !== draft || related.isFetching);

  const showInspector = searchInspectorVisible(hasQuery, mode);
  const { inventoryCount, hasInventoryKinds } = inventoryFilterOptions(
    mode,
    primaryResults,
    relatedResults,
  );
  const showInventoryFilter = showInspector && hasInventoryKinds;
  const filterActive = showInventoryFilter && inventoryOnly;
  const filteredPrimary = useMemo(
    () => (filterActive ? primaryResults.filter(inInventory) : primaryResults),
    [filterActive, primaryResults],
  );
  const filteredRelated = useMemo(
    () => (filterActive ? relatedResults.filter(inInventory) : relatedResults),
    [filterActive, relatedResults],
  );
  const visibleGroups = useMemo(() => {
    if (mode === "related") return filteredRelated;
    if (mode === "all") return [...filteredPrimary, ...filteredRelated];
    return [];
  }, [mode, filteredPrimary, filteredRelated]);
  const counts =
    !waitingForDraft && !primary.isPlaceholderData ? primary.data : undefined;
  const scopeCounts = useUnscopedCounts(
    waitingForDraft ? "" : draft.trim(),
    counts,
    type !== "all",
  );
  const {
    directPhotos,
    similarPhotos,
    photoCount,
    photoCountNote,
    photoLoading,
    photoError,
    retryPhotos,
  } = useDirectPhotoResults({
    draft,
    debouncedDraft,
    type,
    mode,
    primary,
    primaryResults,
    media,
  });
  const resultCounts = {
    all: filteredPrimary.length,
    related: filteredRelated.length,
    photos: photoCount,
    documents: media.documents.length,
  };
  const incomplete = searchIncomplete(
    mode,
    related,
    media,
    mode === "photos" ? photoError : primary.error,
  );
  const countText = incomplete
    ? "Results incomplete"
    : searchCountText(
        mode,
        resultCounts[mode],
        type === "all" ? counts : undefined,
        countIsPending(
          mode,
          mode === "photos" ? photoLoading : isInitialLoading || isRefreshing,
          isRelatedLoading,
          media,
          relatedDraft !== draft,
        ),
        photoCountNote,
      );

  const selection = useMemo(
    () =>
      findSearchSelection(visibleGroups, selectedId) ??
      findSearchSelection(visibleGroups, visibleGroups[0]?.primary.id),
    [selectedId, visibleGroups],
  );
  const activeGroup = selection?.result ?? null;
  const activeId = selection?.id;

  const openDestination = useCallback(
    (item: SearchDestination) => {
      if (activeId) rememberSelection(activeId);
      void navigate(getSearchResultRoute(item));
    },
    [activeId, navigate, rememberSelection],
  );

  // Bring the record See all or Back landed on into view.
  const resultsRef = useRef<HTMLDivElement>(null);
  const landed = selected !== undefined && activeId === selected;
  useEffect(() => {
    const results = resultsRef.current;
    if (!landed || !results) return;
    const reveal = () => {
      const row = results.querySelector(
        `[data-search-result="${CSS.escape(selected)}"]`,
      );
      row?.scrollIntoView({ block: "nearest" });
      return row != null;
    };
    if (reveal()) return;
    // A folded family can mount after the search selection has settled.
    // Stop as soon as its row appears so later refreshes never pull focus back.
    const observer = new MutationObserver(() => {
      if (reveal()) observer.disconnect();
    });
    observer.observe(results, { childList: true, subtree: true });
    return () => observer.disconnect();
  }, [landed, selected]);

  const [recents, setRecents] = useLocalStorage(
    "cubby-search-recents",
    recentSearchesSchema,
    noRecentSearches,
  );

  const recordRecent = useCallback(
    (term: string) => {
      const cleaned = term.trim();
      if (!cleaned) return;
      setRecents((previous) => uniq([cleaned, ...previous]).slice(0, 8));
    },
    [setRecents],
  );

  useSearchPageKeyboard({
    enabled: hasQuery,
    visibleGroups,
    selection,
    inputRef: inputElementRef,
    onSelect: setSelectedId,
    onOpen: openDestination,
  });

  const handleScopeSelect = useCallback(
    (next: SearchableEntity | null) => {
      void navigate({
        to: "/search",
        search: {
          q: draft || undefined,
          type: next ?? undefined,
          selected: selectedId,
        },
      });
    },
    [draft, navigate, selectedId],
  );

  return (
    <Stack gap="md" className="mx-auto w-full max-w-7xl px-2 py-2 sm:px-4">
      <div className="sticky top-[var(--app-chrome-top)] z-20 -mx-2 space-y-1.5 border-b border-border bg-background/95 px-2 pb-2 backdrop-blur-xs sm:-mx-4 sm:px-4">
        <div className="relative">
          <SearchIcon className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted-foreground" />
          <Input
            type="search"
            aria-label="Search Cubby"
            placeholder="Search products, recipes, locations, notes..."
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter") {
                if (event.currentTarget.value.trim()) {
                  recordRecent(event.currentTarget.value);
                }
                if (activeGroup && !waitingForDraft) {
                  event.preventDefault();
                  openDestination(activeGroup.primary);
                }
              }
            }}
            className="min-h-11 pr-16 pl-9 text-base md:min-h-10 md:text-sm [&::-webkit-search-cancel-button]:hidden [&::-webkit-search-decoration]:hidden"
            ref={inputRef}
          />
          <div className="absolute top-1/2 right-2.5 flex -translate-y-1/2 items-center gap-1.5">
            {isRefreshing ? (
              <LoadingIcon
                aria-hidden="true"
                className="size-4 animate-spin text-muted-foreground motion-reduce:animate-none"
              />
            ) : null}
            {hasQuery ? (
              <button
                type="button"
                aria-label="Clear search"
                onClick={() => {
                  setDraft("");
                  inputElementRef.current?.focus();
                }}
                className="rounded-sm p-1 text-muted-foreground hover:bg-muted hover:text-foreground"
              >
                <CloseIcon className="size-3.5" />
              </button>
            ) : (
              <Kbd className="hidden border border-border bg-muted/60 font-mono sm:inline-flex">
                /
              </Kbd>
            )}
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2">
          <SearchScopeStrip
            active={type === "all" ? null : type}
            counts={scopeCounts}
            onSelect={handleScopeSelect}
            maxVisible={7}
            showOverflowMenu
            className="-mx-2 flex-1 basis-64 py-0.5"
          />

          {hasQuery ? (
            <SearchModeTabs
              mode={mode}
              onChange={setMode}
              directCount={primaryResults.length}
              relatedCount={relatedResults.length}
              relatedLoading={isRelatedLoading}
              photoCount={photoCount}
              photosLoading={photoLoading || media.photosPending}
              documentCount={media.documents.length}
              documentsLoading={media.documentsPending}
            />
          ) : null}
        </div>
      </div>

      {receipt}
      {hasQuery && (
        <>
          <div className="flex flex-wrap items-center gap-2 border-b border-border pb-1 text-xs text-muted-foreground">
            <span className="mr-auto tabular-nums">{countText}</span>
            {showInventoryFilter && (
              <Button
                size="sm"
                variant={filterActive ? "secondary" : "ghost"}
                type="button"
                aria-pressed={filterActive}
                onClick={() => setInventoryOnly((value) => !value)}
              >
                In inventory ({inventoryCount})
              </Button>
            )}
            <Button
              size="sm"
              variant={timingsOn ? "secondary" : "ghost"}
              type="button"
              aria-pressed={timingsOn}
              onClick={() => setTimingsOn((value) => !value)}
            >
              <SystemIcon className="size-3.5" />
              Timings
            </Button>
          </div>
          {timingsOn && (
            <SearchDiagnosticsBar
              lanes={laneMetrics}
              countsByKind={counts?.countsByKind}
            />
          )}
        </>
      )}
      {hasQuery ? (
        <div
          ref={resultsRef}
          className={cn(
            "grid grid-cols-1 items-start gap-4",
            showInspector &&
              activeGroup &&
              "md:grid-cols-[minmax(0,1fr)_20rem] lg:grid-cols-[minmax(0,1fr)_24rem]",
          )}
        >
          <SearchPageMainContent
            mode={mode}
            inventoryOnly={filterActive}
            draft={draft}
            queryTerms={queryTerms}
            primaryResults={filteredPrimary}
            relatedResults={filteredRelated}
            media={media}
            directPhotos={directPhotos}
            similarPhotos={similarPhotos}
            mediaDebouncing={relatedDraft !== draft}
            selection={selection}
            onSelect={setSelectedId}
            onOpen={rememberSelection}
            isInitialLoading={isInitialLoading}
            isRefreshing={isRefreshing}
            isRelatedLoading={isRelatedLoading}
            primaryError={waitingForDraft ? null : primary.error}
            onRetryPrimary={() => void primary.refetch()}
            photoError={photoError}
            photoLoading={photoLoading}
            onRetryPhotos={retryPhotos}
            relatedError={relatedShouldSearch ? related.error : null}
            relatedData={relatedShouldSearch ? related.data : undefined}
            showRelatedStatus={relatedDraft === draft}
            onRetryRelated={() => void related.refetch()}
            relatedHeadingId={relatedHeadingId}
            documentsHeadingId={documentsHeadingId}
            onPreview={onRowClick}
            onPrefetch={onRowHover}
            onPrefetchEnd={onRowHoverEnd}
          />

          {showInspector && activeGroup ? (
            <SearchInspectorPane
              group={activeGroup}
              onSelect={openDestination}
              variant="page"
              className="sticky top-[calc(var(--app-chrome-top)+6.75rem)] max-h-[calc(100dvh-var(--app-chrome-top)-8rem)]"
            />
          ) : null}
        </div>
      ) : (
        <SearchLanding
          recents={recents}
          clearRecents={() => setRecents([])}
          onSelect={(term) => {
            setDraft(term);
            recordRecent(term);
          }}
        />
      )}
      <PreviewSheet />
    </Stack>
  );
}

function useSearchPageKeyboard({
  enabled,
  visibleGroups,
  selection,
  inputRef,
  onSelect,
  onOpen,
}: {
  enabled: boolean;
  visibleGroups: readonly SearchResultGroup[];
  selection: SearchSelection | null;
  inputRef: React.RefObject<HTMLInputElement | null>;
  onSelect: (id: string) => void;
  onOpen: (destination: SearchDestination) => void;
}) {
  useEffect(() => {
    if (!enabled) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      const target = event.target instanceof HTMLElement ? event.target : null;
      if (
        target?.closest("button, summary, a, select") &&
        event.key === "Enter"
      )
        return;
      const inInput =
        target?.tagName === "INPUT" ||
        target?.tagName === "TEXTAREA" ||
        target?.isContentEditable === true;

      if (event.key === "/" && !inInput && !event.metaKey && !event.ctrlKey) {
        event.preventDefault();
        inputRef.current?.focus();
        inputRef.current?.select();
        return;
      }

      if (visibleGroups.length === 0) return;

      const moveBy = (delta: number) => {
        const currentIndex = selection
          ? visibleGroups.indexOf(selection.row)
          : -1;
        const nextIndex =
          currentIndex < 0
            ? 0
            : (currentIndex + delta + visibleGroups.length) %
              visibleGroups.length;
        const nextGroup = visibleGroups[nextIndex];
        if (nextGroup) onSelect(nextGroup.primary.id);
      };

      if (event.key === "ArrowDown" || (!inInput && event.key === "j")) {
        event.preventDefault();
        moveBy(1);
      } else if (event.key === "ArrowUp" || (!inInput && event.key === "k")) {
        event.preventDefault();
        moveBy(-1);
      } else if (event.key === "Enter" && !inInput && selection) {
        event.preventDefault();
        onOpen(selection.result.primary);
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [enabled, inputRef, onOpen, onSelect, selection, visibleGroups]);
}

function SearchPageMainContent({
  mode,
  inventoryOnly,
  draft,
  queryTerms,
  primaryResults,
  relatedResults,
  media,
  directPhotos,
  similarPhotos,
  mediaDebouncing,
  selection,
  onSelect,
  onOpen,
  isInitialLoading,
  isRefreshing,
  isRelatedLoading,
  primaryError,
  onRetryPrimary,
  photoError,
  photoLoading,
  onRetryPhotos,
  relatedError,
  relatedData,
  showRelatedStatus,
  onRetryRelated,
  relatedHeadingId,
  documentsHeadingId,
  onPreview,
  onPrefetch,
  onPrefetchEnd,
}: {
  mode: SearchMode;
  inventoryOnly: boolean;
  draft: string;
  queryTerms: readonly string[];
  primaryResults: SearchResultGroup[];
  relatedResults: SearchResultGroup[];
  media: ReturnType<typeof useMediaSearch>;
  directPhotos: SearchDestination[];
  similarPhotos: SearchDestination[];
  mediaDebouncing: boolean;
  selection: SearchSelection | null;
  onSelect: (id: string) => void;
  onOpen: (id: string) => void;
  isInitialLoading: boolean;
  isRefreshing: boolean;
  isRelatedLoading: boolean;
  primaryError: unknown;
  onRetryPrimary: () => void;
  photoError: unknown;
  photoLoading: boolean;
  onRetryPhotos: () => void;
  relatedError: unknown;
  relatedData:
    | { status: "ready" }
    | { status: "unavailable"; reason?: string; detail?: string }
    | undefined;
  showRelatedStatus: boolean;
  onRetryRelated: () => void;
  relatedHeadingId: string;
  documentsHeadingId: string;
  onPreview: SearchPreviewHandler;
  onPrefetch: SearchPreviewHandler;
  onPrefetchEnd: SearchPreviewHandler;
}) {
  if (mode === "related") {
    return (
      <Stack gap="sm" className="min-w-0">
        <Row align="baseline" justify="between" className="px-1">
          <h2 className="inline-flex items-center gap-1.5 font-heading text-sm font-semibold text-foreground">
            <AiIcon className="size-3.5 text-primary" />
            Related by meaning
          </h2>
          <span className="text-xs text-muted-foreground">
            Matches beyond direct text hits
          </span>
        </Row>
        {draft.trim().length < 3 ? (
          <div className="rounded-md border border-border py-10 text-center text-sm text-muted-foreground">
            Type at least 3 characters for meaning-based search.
          </div>
        ) : isRelatedLoading && relatedResults.length === 0 ? (
          <SearchResultsFeedback state="loading" onRetry={onRetryRelated} />
        ) : relatedError ? (
          <SearchServiceNotice
            visible
            error={relatedError}
            title="Related matches"
            onRetry={onRetryRelated}
          />
        ) : relatedData?.status === "unavailable" ? (
          <RelatedStatusNotice
            visible
            error={null}
            data={relatedData}
            onRetry={onRetryRelated}
          />
        ) : relatedResults.length === 0 ? (
          <div className="rounded-md border border-border py-10 text-center text-sm text-muted-foreground">
            {inventoryOnly
              ? "No related matches in inventory."
              : "No additional semantic matches beyond direct results."}
          </div>
        ) : (
          <SearchResults
            data={relatedResults}
            queryTerms={queryTerms}
            selection={selection}
            onSelect={onSelect}
            onOpen={onOpen}
            isLoading={false}
            error={null}
            onRetry={onRetryRelated}
            onPreview={onPreview}
            onPrefetch={onPrefetch}
            onPrefetchEnd={onPrefetchEnd}
          />
        )}
      </Stack>
    );
  }

  if (mode === "photos") {
    return (
      <Stack gap="md" className="min-w-0">
        {photoError ? (
          <SearchServiceNotice
            visible
            title="Direct photo search"
            error={photoError}
            onRetry={onRetryPhotos}
          />
        ) : null}
        {directPhotos.length > 0 && (
          <DirectPhotoResults photos={directPhotos} queryTerms={queryTerms} />
        )}
        {draft.trim().length < 3 ? (
          <div className="rounded-md border border-border py-10 text-center text-sm text-muted-foreground">
            Type at least 3 characters for similar images.
          </div>
        ) : (photoLoading || mediaDebouncing || media.photosPending) &&
          media.photos.length === 0 ? (
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 md:grid-cols-4">
            {SKELETON_ROW_KEYS.map((key) => (
              <Skeleton key={key} className="aspect-square w-full" />
            ))}
          </div>
        ) : media.photosError ? (
          <SearchServiceNotice
            visible
            error={media.photosError}
            title="Photo search"
            onRetry={media.refetchPhotos}
          />
        ) : media.photosStatus === "unavailable" ? (
          <SearchServiceNotice
            visible
            title="Photo search"
            error={null}
            status="unavailable"
            reason={media.photosReason}
            detail={media.photosDetail}
            onRetry={media.refetchPhotos}
          />
        ) : similarPhotos.length > 0 ? (
          <PhotoSearchSection
            photos={similarPhotos}
            queryTerms={queryTerms}
            expanded
          />
        ) : directPhotos.length > 0 || photoError ? null : (
          <div className="rounded-md border border-border py-10 text-center text-sm text-muted-foreground">
            No matching photos for &ldquo;{draft.trim()}&rdquo;.
          </div>
        )}
      </Stack>
    );
  }

  if (mode === "documents") {
    return (
      <Stack gap="md" className="min-w-0">
        {draft.trim().length < 3 ? (
          <div className="rounded-md border border-border py-10 text-center text-sm text-muted-foreground">
            Type at least 3 characters for PDF document search.
          </div>
        ) : (mediaDebouncing || media.documentsPending) &&
          media.documents.length === 0 ? (
          <SearchResultsFeedback
            state="loading"
            onRetry={media.refetchDocuments}
          />
        ) : media.documentsError ? (
          <SearchServiceNotice
            visible
            error={media.documentsError}
            title="PDF document search"
            onRetry={media.refetchDocuments}
          />
        ) : media.documentsStatus === "unavailable" ? (
          <SearchServiceNotice
            visible
            title="PDF document search"
            error={null}
            status="unavailable"
            detail={media.documentsDetail}
            onRetry={media.refetchDocuments}
          />
        ) : media.documents.length > 0 ? (
          <DocumentSearchResults
            results={media.documents}
            queryTerms={queryTerms}
          />
        ) : (
          <div className="rounded-md border border-border py-10 text-center text-sm text-muted-foreground">
            No matching PDF documents for &ldquo;{draft.trim()}&rdquo;.
          </div>
        )}
      </Stack>
    );
  }

  return (
    <Stack gap="md" className="min-w-0">
      <SearchResults
        data={primaryResults}
        queryTerms={queryTerms}
        selection={selection}
        onSelect={onSelect}
        onOpen={onOpen}
        isLoading={isInitialLoading}
        isRefreshing={isRefreshing}
        error={primaryError}
        onRetry={onRetryPrimary}
        onPreview={onPreview}
        onPrefetch={onPrefetch}
        onPrefetchEnd={onPrefetchEnd}
        emptyHint={
          inventoryOnly
            ? "No direct matches in inventory."
            : isRelatedLoading
              ? "Checking related matches by meaning…"
              : relatedResults.length > 0
                ? "No direct matches. Related matches are shown below."
                : undefined
        }
      />

      {relatedResults.length > 0 ? (
        <section
          aria-labelledby={relatedHeadingId}
          className="space-y-1.5 pt-2"
        >
          <Row align="baseline" justify="between" className="px-1">
            <h2
              id={relatedHeadingId}
              className="inline-flex items-center gap-1.5 font-heading text-sm font-semibold text-foreground"
            >
              <AiIcon className="size-3.5 text-primary" />
              Related by meaning ({relatedResults.length})
            </h2>
            <span className="text-xs text-muted-foreground">
              AI semantic matches
            </span>
          </Row>
          <SearchResults
            data={relatedResults}
            queryTerms={queryTerms}
            selection={selection}
            onSelect={onSelect}
            onOpen={onOpen}
            isLoading={false}
            error={null}
            onRetry={() => undefined}
            onPreview={onPreview}
            onPrefetch={onPrefetch}
            onPrefetchEnd={onPrefetchEnd}
          />
        </section>
      ) : null}

      {!inventoryOnly && similarPhotos.length > 0 ? (
        <PhotoSearchSection photos={similarPhotos} queryTerms={queryTerms} />
      ) : null}

      {!inventoryOnly && media.documents.length > 0 ? (
        <section
          aria-labelledby={documentsHeadingId}
          className="space-y-1.5 pt-2"
        >
          <Row align="baseline" justify="between" className="px-1">
            <h2
              id={documentsHeadingId}
              className="inline-flex items-center gap-1.5 font-heading text-sm font-semibold text-foreground"
            >
              <PdfIcon className="size-3.5 text-muted-foreground" />
              Documents ({media.documents.length})
            </h2>
            <span className="text-xs text-muted-foreground">
              PDF manuals & receipts
            </span>
          </Row>
          <DocumentSearchResults
            results={media.documents}
            queryTerms={queryTerms}
          />
        </section>
      ) : null}

      {!inventoryOnly && (
        <SearchServiceNotice
          visible
          title="Photo search"
          error={media.photosError}
          status={media.photosStatus}
          reason={media.photosReason}
          detail={media.photosDetail}
          onRetry={media.refetchPhotos}
        />
      )}
      {!inventoryOnly && (
        <SearchServiceNotice
          visible
          title="PDF document search"
          error={media.documentsError}
          status={media.documentsStatus}
          detail={media.documentsDetail}
          onRetry={media.refetchDocuments}
        />
      )}
      <RelatedStatusNotice
        visible={showRelatedStatus}
        error={relatedError}
        data={relatedData}
        onRetry={onRetryRelated}
      />
    </Stack>
  );
}

function SearchModeTabs({
  mode,
  onChange,
  directCount,
  relatedCount,
  relatedLoading,
  photoCount,
  photosLoading,
  documentCount,
  documentsLoading,
}: {
  mode: SearchMode;
  onChange: (mode: SearchMode) => void;
  directCount: number;
  relatedCount: number;
  relatedLoading: boolean;
  photoCount: number;
  photosLoading: boolean;
  documentCount: number;
  documentsLoading: boolean;
}) {
  const tabs: {
    id: SearchMode;
    label: string;
    count: number;
    loading?: boolean;
    icon?: typeof AiIcon;
  }[] = [
    { id: "all", label: "All", count: directCount },
    {
      id: "related",
      label: "Related",
      count: relatedCount,
      loading: relatedLoading,
      icon: AiIcon,
    },
    {
      id: "photos",
      label: "Photos",
      count: photoCount,
      loading: photosLoading,
      icon: ImageIcon,
    },
    {
      id: "documents",
      label: "Docs",
      count: documentCount,
      loading: documentsLoading,
      icon: PdfIcon,
    },
  ];
  return (
    <fieldset
      aria-label="Search result sections"
      className="inline-flex shrink-0 items-center gap-0.5 rounded-sm border border-border bg-muted/30 p-0.5"
    >
      {tabs.map((tab) => {
        const active = mode === tab.id;
        const Icon = tab.icon;
        return (
          <button
            key={tab.id}
            type="button"
            aria-pressed={active}
            onClick={() => onChange(tab.id)}
            className={cn(
              "inline-flex items-center gap-1 rounded-[3px] px-2 py-1 text-xs font-medium transition-colors duration-100",
              active
                ? "bg-background text-foreground shadow-2xs"
                : "text-muted-foreground hover:text-foreground",
            )}
          >
            {Icon ? <Icon className="size-3 shrink-0" /> : null}
            <span>{tab.label}</span>
            {tab.loading && tab.count === 0 ? (
              <LoadingIcon className="size-3 animate-spin text-muted-foreground motion-reduce:animate-none" />
            ) : tab.count > 0 ? (
              <span className="font-mono text-2xs text-muted-foreground tabular-nums">
                {tab.count}
              </span>
            ) : null}
          </button>
        );
      })}
    </fieldset>
  );
}

function DirectPhotoResults({
  photos,
  queryTerms,
}: {
  photos: readonly SearchDestination[];
  queryTerms: readonly string[];
}) {
  return (
    <section aria-label="Matching photos" className="space-y-1">
      <h2 className="text-sm font-semibold">
        Matching photos ({photos.length})
      </h2>
      {photos.map((photo) => (
        <Link
          key={photo.id}
          {...getSearchResultRoute(photo)}
          className="flex items-center gap-2 rounded-sm border border-border p-2 text-sm"
        >
          <SearchResultMedia item={photo} />
          <HighlightMatch text={photo.title} terms={queryTerms} />
        </Link>
      ))}
    </section>
  );
}

function PhotoSearchSection({
  photos,
  queryTerms,
  expanded = false,
}: {
  photos: readonly SearchDestination[];
  queryTerms: readonly string[];
  expanded?: boolean;
}) {
  return (
    <section aria-label="Similar images" className="space-y-2 pt-2">
      <Disclosure
        summary={`Explore similar images (${photos.length} ${photos.length === 1 ? "suggestion" : "suggestions"})`}
      >
        <div
          className={cn(
            "grid gap-2.5",
            expanded
              ? "grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5"
              : "grid-cols-2 sm:grid-cols-3 md:grid-cols-4",
          )}
        >
          {photos.map((photo) => (
            <Link
              key={photo.id}
              {...getSearchResultRoute(photo)}
              className="group overflow-hidden rounded-md border border-border bg-card transition-colors hover:border-primary/50 hover:bg-muted/30"
            >
              <div className="aspect-square w-full overflow-hidden bg-muted/40">
                {photo.imageUrl ? (
                  <img
                    src={photo.imageUrl}
                    alt={photo.title}
                    loading="lazy"
                    className="size-full object-cover transition-transform duration-150 group-hover:scale-[1.02]"
                  />
                ) : (
                  <div className="flex size-full items-center justify-center">
                    <SearchResultMedia item={photo} variant="list" />
                  </div>
                )}
              </div>
              <div className="space-y-0.5 px-2 py-1.5">
                <div className="truncate text-xs font-medium text-foreground group-hover:text-primary">
                  <HighlightMatch text={photo.title} terms={queryTerms} />
                </div>
                <div className="font-mono text-2xs text-muted-foreground tabular-nums">
                  {photo.id}
                </div>
              </div>
            </Link>
          ))}
        </div>
      </Disclosure>
    </section>
  );
}

function RelatedStatusNotice({
  visible,
  error,
  data,
  onRetry,
}: {
  visible: boolean;
  error: unknown;
  data:
    | { status: "ready" }
    | { status: "unavailable"; reason?: string; detail?: string }
    | undefined;
  onRetry: () => void;
}) {
  return (
    <SearchServiceNotice
      visible={visible}
      title="Related matches"
      error={error}
      status={data?.status}
      reason={data?.status === "unavailable" ? data.reason : undefined}
      detail={data?.status === "unavailable" ? data.detail : undefined}
      onRetry={onRetry}
    />
  );
}

function SearchResults({
  data,
  queryTerms,
  selection,
  onSelect,
  onOpen,
  isLoading,
  isRefreshing = false,
  error,
  onRetry,
  onPreview,
  onPrefetch,
  onPrefetchEnd,
  emptyHint,
}: {
  data: SearchResultGroup[];
  queryTerms: readonly string[];
  selection: SearchSelection | null;
  onSelect: (id: string) => void;
  /** Runs before a result link leaves the page. */
  onOpen: (id: string) => void;
  isLoading: boolean;
  isRefreshing?: boolean;
  error: unknown;
  onRetry: () => void;
  onPreview: SearchPreviewHandler;
  onPrefetch: SearchPreviewHandler;
  onPrefetchEnd: SearchPreviewHandler;
  emptyHint?: string;
}) {
  const families = useExpandedFamilies();
  // Landing on a folded sibling opens its family, and it stays open once the
  // selection moves on.
  const siblingFamily =
    selection?.isFoldedSibling && data.includes(selection.row)
      ? selection.row
      : null;
  const siblingFamilyKey = siblingFamily?.key;
  const { toggle } = families;
  useEffect(() => {
    if (siblingFamilyKey) toggle(siblingFamilyKey, true);
  }, [siblingFamilyKey, toggle]);
  const toggleFamily = (group: SearchResultGroup) => {
    if (group === siblingFamily) {
      onSelect(group.primary.id);
      toggle(group.key, false);
    } else toggle(group.key);
  };
  const isExpanded = (group: SearchResultGroup) =>
    group === siblingFamily || families.isExpanded(group.key);
  const feedback = getSearchResultsFeedback({
    isLoading,
    error,
    resultCount: data.length,
  });
  if (feedback) {
    return (
      <SearchResultsFeedback
        state={feedback}
        error={error}
        onRetry={onRetry}
        emptyHint={emptyHint}
      />
    );
  }
  const reserveToggleSlot = data.some((group) =>
    group.kind === "product"
      ? productFamilyHasChildren(group)
      : searchGroupHasFoldedSiblings(group),
  );
  return (
    <div
      className={cn(
        "overflow-hidden rounded-md border border-border bg-card transition-opacity duration-150",
        isRefreshing && "opacity-75",
      )}
    >
      {data.map((group) =>
        group.kind === "product" ? (
          <ProductSearchRow
            key={group.key}
            expanded={isExpanded(group)}
            selectedId={selection?.id}
            group={group}
            queryTerms={queryTerms}
            reserveToggleSlot={reserveToggleSlot}
            onSelect={onSelect}
            onOpen={onOpen}
            onPreview={onPreview}
            onPrefetch={onPrefetch}
            onPrefetchEnd={onPrefetchEnd}
            onToggle={() => toggleFamily(group)}
          />
        ) : (
          <SearchRow
            key={group.key}
            expanded={isExpanded(group)}
            selectedId={selection?.id}
            group={group}
            queryTerms={queryTerms}
            reserveToggleSlot={reserveToggleSlot}
            onSelect={onSelect}
            onOpen={onOpen}
            onPreview={onPreview}
            onPrefetch={onPrefetch}
            onPrefetchEnd={onPrefetchEnd}
            onToggle={() => toggleFamily(group)}
          />
        ),
      )}
    </div>
  );
}

function SearchRow({
  group,
  expanded,
  selectedId,
  queryTerms,
  reserveToggleSlot,
  onSelect,
  onOpen,
  onPreview,
  onPrefetch,
  onPrefetchEnd,
  onToggle,
}: {
  group: Extract<SearchResultGroup, { kind: "entity" }>;
  expanded: boolean;
  selectedId: string | undefined;
  queryTerms: readonly string[];
  reserveToggleSlot: boolean;
  onSelect: (id: string) => void;
  onOpen: (id: string) => void;
  onPreview: SearchPreviewHandler;
  onPrefetch: SearchPreviewHandler;
  onPrefetchEnd: SearchPreviewHandler;
  onToggle: () => void;
}) {
  const item = group.primary;
  const selected = selectedId === item.id;
  const previewRow = { original: item };
  const snippet = getSearchMatchSnippet(item, true);
  const hasSiblings = searchGroupHasFoldedSiblings(group);
  const foldLabel = foldedSiblingsLabel(group);
  const regionId = `search-siblings-${item.id}`;
  const rawContext = searchHitContext(item);
  const formattedContext = rawContext
    ? formatSearchContextText(rawContext)
    : null;
  const subtitleParts = [
    entities[item.entityKind].label,
    item.typeHint && formatSearchContextText(item.typeHint),
    formattedContext,
  ].filter((part): part is string => Boolean(part));

  return (
    <div className="border-b border-border last:border-b-0">
      <div
        data-search-result={item.id}
        className={cn(
          "group relative flex items-center gap-3 px-2.5 py-2 transition-colors",
          SEARCH_RESULT_SCROLL_MARGIN,
          selected ? "bg-accent/70" : "hover:bg-muted/45",
        )}
      >
        <button
          type="button"
          aria-label={`Inspect ${item.title}`}
          aria-pressed={selected}
          onClick={() => onSelect(item.id)}
          className="absolute inset-0 z-0 cursor-pointer focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-primary"
        />
        {reserveToggleSlot ? (
          hasSiblings ? (
            <ProductFamilyToggle
              group={group}
              expanded={expanded}
              regionId={regionId}
              onToggle={onToggle}
              className="relative z-10 size-7"
            />
          ) : (
            <span
              aria-hidden="true"
              className="relative z-10 size-7 shrink-0"
            />
          )
        ) : null}
        <span className="pointer-events-none relative z-10 shrink-0">
          <SearchResultMedia item={item} variant="list" />
        </span>
        <div className="pointer-events-none relative z-10 min-w-0 flex-1">
          <div className="flex min-w-0 items-center gap-1.5">
            <Link
              {...getSearchResultRoute(item)}
              onClick={() => onOpen(item.id)}
              onPointerEnter={(event) => {
                if (event.pointerType !== "touch") onPrefetch(previewRow);
              }}
              onPointerLeave={(event) => {
                if (event.pointerType !== "touch") onPrefetchEnd(previewRow);
              }}
              onFocus={() => {
                onSelect(item.id);
                onPrefetch(previewRow);
              }}
              onBlur={() => onPrefetchEnd(previewRow)}
              className="pointer-events-auto inline-block min-w-0 truncate text-sm font-medium text-foreground hover:text-primary"
            >
              <HighlightMatch text={item.title} terms={queryTerms} />
            </Link>
            {foldLabel ? (
              <button
                type="button"
                aria-expanded={expanded}
                aria-controls={regionId}
                onClick={onToggle}
                className="pointer-events-auto shrink-0 rounded-chip border border-border bg-muted/60 px-1.5 py-0.5 font-mono text-2xs font-medium text-muted-foreground tabular-nums hover:bg-muted hover:text-foreground focus-visible:outline-2 focus-visible:outline-primary"
              >
                {foldLabel}
              </button>
            ) : null}
          </div>
          <SearchMatchOrigin hit={item} />
          {subtitleParts.length > 0 ? (
            <span className="block truncate text-xs text-muted-foreground">
              <HighlightMatch
                text={subtitleParts.join(" · ")}
                terms={queryTerms}
              />
            </span>
          ) : null}
          {snippet ? (
            <span className="mt-0.5 block truncate text-xs text-muted-foreground">
              <MatchSnippet snippet={snippet} />
            </span>
          ) : null}
          {group.linkedProduct ? (
            <span className="block truncate text-2xs text-muted-foreground">
              Linked to {group.linkedProduct.title}
            </span>
          ) : null}
        </div>
        <PreviewButton onClick={() => onPreview(previewRow)} />
        <SearchFacts
          item={item}
          className="pointer-events-none relative z-10 hidden sm:block"
        />
        <SearchShortcode
          item={item}
          className="pointer-events-none relative z-10 hidden sm:inline"
        />
      </div>
      {expanded && hasSiblings && group.foldedSiblings ? (
        <ProductFamilyRegion id={regionId} group={group} className="border-t">
          <FoldedSiblingLinks
            siblings={group.foldedSiblings}
            queryTerms={queryTerms}
            selectedId={selectedId}
            onSelect={onSelect}
            onOpen={onOpen}
          />
        </ProductFamilyRegion>
      ) : null}
    </div>
  );
}

function PreviewButton({ onClick }: { onClick: () => void }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="relative z-10 shrink-0 text-xs font-medium text-muted-foreground hover:text-primary md:hidden"
    >
      Preview
    </button>
  );
}

/** A product row's expanded children: folded siblings, placements, kit placements, and matched records. */
function ProductFamilyLinks({
  id,
  group,
  queryTerms,
  selectedId,
  onSelect,
  onOpen,
}: {
  id: string;
  group: ProductSearchGroup;
  queryTerms: readonly string[];
  selectedId: string | undefined;
  onSelect: (id: string) => void;
  onOpen: (id: string) => void;
}) {
  const family = useProductFamilyDetails(group, true);
  const { children } = productFamilyChildren(
    group,
    Number.POSITIVE_INFINITY,
    family,
  );
  return (
    <ProductFamilyRegion id={id} group={group} className="border-t">
      {group.foldedSiblings?.length ? (
        <FoldedSiblingLinks
          siblings={group.foldedSiblings}
          queryTerms={queryTerms}
          selectedId={selectedId}
          onSelect={onSelect}
          onOpen={onOpen}
        />
      ) : null}
      {family.isLoading ? (
        <div
          aria-label="Loading placements"
          className="space-y-1.5 px-5 py-1.5"
        >
          <Skeleton className="h-8 w-full" />
          <Skeleton className="h-8 w-4/5" />
        </div>
      ) : null}
      {children.map((child) => (
        <Link
          key={child.key}
          {...getSearchResultRoute(child.destination)}
          onClick={() => onOpen(group.primary.id)}
          className="flex min-h-11 items-center gap-3 px-5 py-1.5 hover:bg-muted/60"
        >
          <ProductFamilyChildContent child={child} />
        </Link>
      ))}
    </ProductFamilyRegion>
  );
}

function ProductSearchRow({
  expanded,
  selectedId,
  group,
  queryTerms,
  reserveToggleSlot,
  onSelect,
  onOpen,
  onPreview,
  onPrefetch,
  onPrefetchEnd,
  onToggle,
}: {
  expanded: boolean;
  selectedId: string | undefined;
  group: ProductSearchGroup;
  queryTerms: readonly string[];
  reserveToggleSlot: boolean;
  onSelect: (id: string) => void;
  onOpen: (id: string) => void;
  onPreview: SearchPreviewHandler;
  onPrefetch: SearchPreviewHandler;
  onPrefetchEnd: SearchPreviewHandler;
  onToggle: () => void;
}) {
  const previewRow = { original: group.primary };
  const selected = selectedId === group.primary.id;
  const regionId = `search-family-${group.primary.id}`;
  const hasChildren = productFamilyHasChildren(group);
  const foldLabel = foldedSiblingsLabel(group);
  const snippet = getSearchMatchSnippet(group.bestMatch, true);
  const summaryParts = [
    entities.product.label,
    group.primary.typeHint && formatSearchContextText(group.primary.typeHint),
    formatSearchContextText(searchHitContext(group.primary) ?? ""),
    productFamilySummary(group) || null,
  ].filter((part): part is string => Boolean(part));

  return (
    <div className="border-b border-border last:border-b-0">
      <div
        data-search-result={group.primary.id}
        className={cn(
          "group relative flex items-center gap-3 px-2.5 py-2 transition-colors",
          SEARCH_RESULT_SCROLL_MARGIN,
          selected ? "bg-accent/70" : "hover:bg-muted/45",
        )}
      >
        <button
          type="button"
          aria-label={`Inspect ${group.primary.title}`}
          aria-pressed={selected}
          onClick={() => onSelect(group.primary.id)}
          className="absolute inset-0 z-0 cursor-pointer focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-primary"
        />
        {reserveToggleSlot ? (
          hasChildren ? (
            <ProductFamilyToggle
              group={group}
              expanded={expanded}
              regionId={regionId}
              onToggle={onToggle}
              className="relative z-10 size-7"
            />
          ) : (
            <span
              aria-hidden="true"
              className="relative z-10 size-7 shrink-0"
            />
          )
        ) : null}
        <span className="pointer-events-none relative z-10 shrink-0">
          <SearchResultMedia item={group.primary} variant="list" />
        </span>
        <div className="pointer-events-none relative z-10 min-w-0 flex-1">
          <div className="flex min-w-0 items-center gap-1.5">
            <Link
              {...getSearchResultRoute(group.primary)}
              onClick={() => onOpen(group.primary.id)}
              onPointerEnter={(event) => {
                if (event.pointerType !== "touch") onPrefetch(previewRow);
              }}
              onPointerLeave={(event) => {
                if (event.pointerType !== "touch") onPrefetchEnd(previewRow);
              }}
              onFocus={() => {
                onSelect(group.primary.id);
                onPrefetch(previewRow);
              }}
              onBlur={() => onPrefetchEnd(previewRow)}
              className="pointer-events-auto inline-block min-w-0 truncate text-sm font-medium text-foreground hover:text-primary"
            >
              <HighlightMatch text={group.primary.title} terms={queryTerms} />
            </Link>
            {foldLabel ? (
              <button
                type="button"
                aria-expanded={expanded}
                aria-controls={regionId}
                onClick={onToggle}
                className="pointer-events-auto shrink-0 rounded-chip border border-border bg-muted/60 px-1.5 py-0.5 font-mono text-2xs font-medium text-muted-foreground tabular-nums hover:bg-muted hover:text-foreground focus-visible:outline-2 focus-visible:outline-primary"
              >
                {foldLabel}
              </button>
            ) : null}
          </div>
          <SearchMatchOrigin hit={group.bestMatch} />
          {summaryParts.length > 0 ? (
            <span className="block truncate text-xs text-muted-foreground">
              <HighlightMatch
                text={summaryParts.join(" · ")}
                terms={queryTerms}
              />
            </span>
          ) : null}
          {snippet ? (
            <span className="mt-0.5 block truncate text-xs text-muted-foreground">
              <MatchSnippet snippet={snippet} />
            </span>
          ) : null}
        </div>
        <PreviewButton onClick={() => onPreview(previewRow)} />
        <SearchFacts
          item={group.primary}
          className="pointer-events-none relative z-10 hidden sm:block"
        />
        <SearchShortcode
          item={group.primary}
          className="pointer-events-none relative z-10 hidden sm:inline"
        />
      </div>
      {expanded && hasChildren ? (
        <ProductFamilyLinks
          id={regionId}
          group={group}
          queryTerms={queryTerms}
          selectedId={selectedId}
          onSelect={onSelect}
          onOpen={onOpen}
        />
      ) : null}
    </div>
  );
}

function DocumentSearchResults({
  results,
  queryTerms,
}: {
  results: readonly DocumentSearchHit[];
  queryTerms: readonly string[];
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
            className="flex flex-col gap-0.5 px-3 py-2.5 hover:bg-muted/45"
          >
            <div className="flex items-baseline justify-between gap-2">
              <div className="min-w-0 flex-1 truncate">
                <Link
                  {...getSearchResultRoute(destination)}
                  className="text-sm font-medium hover:text-primary"
                >
                  <HighlightMatch text={hit.filename} terms={queryTerms} />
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
              <HighlightMatch text={hit.snippet} terms={queryTerms} />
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
  emptyHint,
}: {
  state: SearchResultsFeedbackState;
  error?: unknown;
  onRetry: () => void;
  emptyHint?: string;
}) {
  if (state === "loading") {
    return (
      <output className="block space-y-1.5 py-2 text-xs text-muted-foreground">
        <span>Searching…</span>
        {SKELETON_ROW_KEYS.map((key) => (
          <Skeleton key={key} className="h-12 w-full" />
        ))}
      </output>
    );
  }
  if (state === "error") {
    return (
      <div className="flex justify-center py-8">
        <ErrorDisplay error={error} title="search results" onRetry={onRetry} />
      </div>
    );
  }
  return (
    <div className="rounded-md border border-border py-8 text-center text-sm text-muted-foreground">
      {emptyHint ?? "No direct matches."}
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
    <Stack gap="md" className="max-w-2xl">
      {recents.length > 0 ? (
        <Stack gap="xs">
          <Row align="center" justify="between" className="px-1">
            <span className="eyebrow font-medium">Recent searches</span>
            <button
              type="button"
              onClick={clearRecents}
              className="text-xs font-medium text-muted-foreground hover:text-foreground"
            >
              Clear
            </button>
          </Row>
          <div className="overflow-hidden rounded-md border border-border bg-card">
            {recents.map((term) => (
              <Row
                as="button"
                align="center"
                gap="sm"
                key={term}
                type="button"
                onClick={() => onSelect(term)}
                className="w-full border-b border-border px-3 py-2 text-left text-sm last:border-b-0 hover:bg-muted/50"
              >
                <SearchIcon className="size-4 shrink-0 text-muted-foreground" />
                <span className="truncate">{term}</span>
              </Row>
            ))}
          </div>
        </Stack>
      ) : (
        <div className="flex h-48 flex-col items-center justify-center gap-2 rounded-md border border-dashed border-border text-muted-foreground">
          <SearchIcon className="size-8 opacity-40" />
          <span className="text-sm">Start typing to search across Cubby</span>
          <span className="text-xs">
            Direct text matches, meaning-based AI matches, photos, and PDFs
          </span>
        </div>
      )}
    </Stack>
  );
}
