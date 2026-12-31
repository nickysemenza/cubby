import type {
  SearchableEntity,
  SearchDestination,
  SearchResultGroup,
} from "@cubby/schemas/search";
import {
  type ParsedShortcode,
  parseShortcode,
} from "@cubby/schemas/values/shortcode";
import { useQuery } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { cn } from "cn";
import * as React from "react";
import { z } from "zod";

import { installFeatures } from "~/domains/registry";
import { productFamilySummary } from "~/domains/search/ui/product-family";
import {
  useUnscopedCounts,
  withoutShownItems,
} from "~/domains/search/ui/search-results";
import {
  buildVisibleSearchScopes,
  SearchScopeStrip,
} from "~/domains/search/ui/search-scope-strip";
import type { ActionItem } from "~/entity/actions/action-items";
import type { EntityActionRow } from "~/entity/actions/entity-actions";
import {
  EntityEditDialog,
  type EntityEditDialogRequest,
} from "~/entity/editing/entity-edit-dialog";
import {
  EntityIcon,
  entities,
  entityDetailParams,
  isBrowserRoutedEntity,
} from "~/entity/entities";
import { entityDetailFor } from "~/entity/entity-detail";
import { completeNavLeaves } from "~/entity/navigation/nav-items";
import type { NavItem } from "~/entity/navigation/nav-items";
import {
  SearchFacts,
  SearchShortcode,
} from "~/entity/presentation/search-facts";
import {
  formatSearchContextText,
  getSearchMatchSnippet,
  getSearchMatchText,
  getSearchResultRoute,
  HighlightMatch,
  MatchSnippet,
  SearchResultMedia,
  searchHitContext,
} from "~/entity/presentation/search-utils";
import { useDebug } from "~/lib/hooks/use-debug";
import { useLocalStorage } from "~/lib/hooks/use-local-storage";
import { CloseIcon } from "~/ui/icons/close.gen";
import { EqualsIcon } from "~/ui/icons/equals.gen";
import { SearchIcon } from "~/ui/icons/search.gen";
import { Badge } from "~/ui/primitives/badge";
import {
  CommandDialog,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
  CommandSeparator,
} from "~/ui/primitives/command";
import { Kbd } from "~/ui/primitives/kbd";
import { Spinner } from "~/ui/primitives/spinner";

import { recordCommandMenuOpened } from "./command-menu-loader";
import {
  canonicalCommandPage,
  commandPageLabel,
  commandPagePath,
  recentCommandPages,
  rememberCommandPage,
  uniqueCommandPages,
} from "./command-navigation";
import {
  EntityPaletteActionGroup,
  EntityPaletteActionsHost,
  type PaletteAction,
} from "./entity-palette-actions";
import { PaletteSearchNotice } from "./palette-search-notice";
import { parsePastedShortcode } from "./pasted-shortcode";
import { quickActions } from "./quick-actions";
import { matchingSlashCommands, parseQuickAdd } from "./quick-add";
import {
  QuickAddDraftGroup,
  QuickAddExamples,
  SlashCommandGroup,
} from "./quick-add-draft";
import {
  CommandHighlightObserver,
  CommandSearchPreviewPane,
  highlightedSearchResult,
  searchGroupItemValue,
} from "./search-preview-pane";
import { parseCommandSearchScope } from "./search-scope";
import { unfoldSearchGroupsForCommandMenu } from "./unfold-groups";
import { useConversionAnswer } from "./use-conversion-answer";
import { useGlobalSearch } from "./use-global-search";

// The palette opens on public pages too, outside the authenticated route chunk
// that otherwise installs the feature registry; its entity actions read it.
installFeatures();

const quickActionPaths = new Set(
  quickActions.filter((action) => !action.search).map((action) => action.path),
);
type RoutedNavItem = NavItem & { to: string };
const hasRoutedPath = (leaf: NavItem): leaf is RoutedNavItem =>
  typeof leaf.to === "string";
const RECENT_PAGE_LIMIT = 5;
const recentPagesSchema = z.array(z.string());
const noRecentPages: string[] = [];
const goToLeaves = uniqueCommandPages(
  completeNavLeaves.filter(
    (leaf): leaf is RoutedNavItem =>
      hasRoutedPath(leaf) && !quickActionPaths.has(leaf.to),
  ),
);

interface GlobalCommandMenuProps {
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
}

type GoToPage = (
  path: string,
  searchParams?:
    | { create?: true; upload?: true }
    | Readonly<Record<string, string>>,
) => void;

function useShortcodePreview(
  search: string,
  searchScope: SearchableEntity | null,
) {
  const parsedShortcode = searchScope ? null : parseShortcode(search);
  const locationQuery = useQuery({
    ...entityDetailFor("location").queryOptions(
      parsedShortcode?.type === "location"
        ? parsedShortcode.shortcode
        : "LOC-2222",
    ),
    enabled: parsedShortcode?.type === "location",
  });
  const productQuery = useQuery({
    ...entityDetailFor("product").queryOptions(
      parsedShortcode?.type === "product"
        ? parsedShortcode.shortcode
        : "PRD-2222",
    ),
    enabled: parsedShortcode?.type === "product",
  });
  const recipeQuery = useQuery({
    ...entityDetailFor("recipe").queryOptions(
      parsedShortcode?.type === "recipe"
        ? parsedShortcode.shortcode
        : "RCP-2222",
    ),
    enabled: parsedShortcode?.type === "recipe",
  });
  const preview =
    parsedShortcode?.type === "location"
      ? locationQuery
      : parsedShortcode?.type === "product"
        ? productQuery
        : parsedShortcode?.type === "recipe"
          ? recipeQuery
          : undefined;

  return {
    parsedShortcode,
    shortcodeRecord: preview?.data ?? undefined,
    shortcodePending: preview?.isPending === true,
  };
}

export function GlobalCommandMenu({
  open: externalOpen,
  onOpenChange: externalOnOpenChange,
}: GlobalCommandMenuProps = {}) {
  const [internalOpen, setInternalOpen] = React.useState(false);
  const open = externalOpen ?? internalOpen;
  const setOpen = externalOnOpenChange ?? setInternalOpen;
  const [search, setSearch] = React.useState("");
  const [showSimilarPhotos, setShowSimilarPhotos] = React.useState(false);
  React.useEffect(() => setShowSimilarPhotos(false), [search, open]);
  const [searchScope, setSearchScope] = React.useState<SearchableEntity | null>(
    null,
  );
  const searchInputRef = React.useRef<HTMLInputElement>(null);
  const [draftEditor, setDraftEditor] =
    React.useState<EntityEditDialogRequest | null>(null);
  const navigate = useNavigate();
  const { isDevtoolsVisible } = useDebug();

  React.useEffect(() => {
    if (open) recordCommandMenuOpened();
  }, [open]);

  const {
    results,
    relatedResults,
    isRelatedLoading,
    relatedError,
    relatedStatus,
    retryRelated,
    media,
    filteredActions,
    isLoading,
    isRefreshing,
    isEmpty,
    error,
    retry,
    counts,
  } = useGlobalSearch(
    // A `/command` is composer input, never search text.
    !open || (!searchScope && search.trimStart().startsWith("/")) ? "" : search,
    searchScope ?? undefined,
  );
  const conversion = useConversionAnswer(
    searchScope || search.trimStart().startsWith("/") ? "" : search,
  );
  const { parsedShortcode, shortcodeRecord, shortcodePending } =
    useShortcodePreview(search, searchScope);

  const navigateToShortcode = (target: ParsedShortcode) => {
    if (!isBrowserRoutedEntity(target.type)) return;
    void navigate({
      to: entities[target.type].routes.detail,
      params: entityDetailParams(target.shortcode),
    });
    setOpen(false);
  };

  const goToShortcode = () => {
    if (!parsedShortcode) return;
    navigateToShortcode(parsedShortcode);
  };

  React.useEffect(() => {
    if (!open) {
      setSearch("");
      setSearchScope(null);
    }
  }, [open]);

  const goToEntity = (entityKind: SearchableEntity, shortcode: string) => {
    const entity = entities[entityKind];
    if (entity) {
      void navigate({
        to: entity.routes.detail,
        params: entityDetailParams(shortcode),
      });
      setOpen(false);
    }
  };

  // Keep record labels and links in this mounted session only.
  const [recentRecords, setRecentRecords] = React.useState<SearchDestination[]>(
    [],
  );
  const goToSearchResult = (item: SearchDestination) => {
    setRecentRecords((previous) =>
      [
        item,
        ...previous.filter(
          (record) =>
            record.id !== item.id || record.entityKind !== item.entityKind,
        ),
      ].slice(0, RECENT_PAGE_LIMIT),
    );
    void navigate(getSearchResultRoute(item));
    setOpen(false);
  };

  const [recentPages, setRecentPages] = useLocalStorage(
    "command-menu:recent-pages",
    recentPagesSchema,
    noRecentPages,
  );
  const goToPage: GoToPage = (path, searchParams) => {
    path = canonicalCommandPage(path);
    setRecentPages((recent) =>
      rememberCommandPage(
        recent,
        { to: path, search: searchParams },
        RECENT_PAGE_LIMIT,
      ),
    );
    void navigate({
      to: path,
      search: searchParams ? { ...searchParams } : undefined,
    });
    setOpen(false);
  };

  const trimmedSearch = search.trim();
  const hasSearch = trimmedSearch.length > 0;
  const quickAdd = searchScope ? null : parseQuickAdd(search);
  const slashCommands =
    searchScope || quickAdd ? null : matchingSlashCommands(search);
  const pages =
    searchScope || quickAdd || slashCommands ? [] : matchingPages(search);
  const hasResults = (results?.length ?? 0) > 0;
  const hasRelatedResults = relatedResults.length > 0;
  const similarPhotos = withoutShownItems(
    media.photos,
    (results ?? []).map((group) => group.primary),
  );
  const scopeLabel = searchScope ? entities[searchScope].pluralLabel : null;
  const showSplitView =
    hasSearch && !quickAdd && !slashCommands && !parsedShortcode;

  const scopeCounts = useUnscopedCounts(
    trimmedSearch,
    counts,
    searchScope !== null,
  );

  const visibleScopes = React.useMemo(
    () =>
      buildVisibleSearchScopes({
        active: searchScope,
        counts: scopeCounts,
        maxVisible: 7,
      }).visible,
    [scopeCounts, searchScope],
  );

  const cycleScope = (direction: 1 | -1) => {
    const currentIndex = visibleScopes.indexOf(searchScope);
    const nextIndex =
      (currentIndex + direction + visibleScopes.length) % visibleScopes.length;
    setSearchScope(visibleScopes[nextIndex] ?? null);
    searchInputRef.current?.focus();
  };

  const highlightedItem = React.useRef<string | undefined>(undefined);
  const onHighlight = React.useCallback((itemValue: string | undefined) => {
    highlightedItem.current = itemValue;
  }, []);
  const seeAll = () => {
    if (!hasSearch) return;
    void navigate({
      to: "/search",
      search: {
        q: trimmedSearch,
        type: searchScope ?? undefined,
        selected: highlightedSearchResult(
          [...(results ?? []), ...relatedResults],
          highlightedItem.current,
        )?.id,
      },
    });
    setOpen(false);
  };

  const handleSearchChange = (value: string) => {
    if (!searchScope) {
      const parsed = parseCommandSearchScope(value);
      if (parsed.entityKind) {
        setSearchScope(parsed.entityKind);
        setSearch(parsed.query);
        return;
      }
    }
    setSearch(value);
  };

  const handleSearchPaste = (event: React.ClipboardEvent<HTMLInputElement>) => {
    const target = parsePastedShortcode({
      currentValue: event.currentTarget.value,
      pastedText: event.clipboardData.getData("text/plain"),
      selectionStart: event.currentTarget.selectionStart,
      selectionEnd: event.currentTarget.selectionEnd,
    });
    if (!target || !isBrowserRoutedEntity(target.type)) return;

    event.preventDefault();
    navigateToShortcode(target);
  };

  const openDraftEditor = (request: EntityEditDialogRequest) => {
    setOpen(false);
    setDraftEditor(request);
  };

  const findWhere = (term: string) => {
    setSearchScope("inventory");
    setSearch(term);
    searchInputRef.current?.focus();
  };

  const fillSearch = (text: string) => {
    setSearch(text);
    searchInputRef.current?.focus();
  };

  const clearSearchScope = () => {
    setSearchScope(null);
    searchInputRef.current?.focus();
  };

  return (
    <>
      <EntityPaletteActionsHost
        entity={
          parsedShortcode && isBrowserRoutedEntity(parsedShortcode.type)
            ? parsedShortcode.type
            : null
        }
      >
        {(entityActions) => (
          <CommandDialog
            open={open}
            onOpenChange={setOpen}
            shouldFilter={false}
            className={cn(showSplitView ? "sm:max-w-4xl" : "sm:max-w-2xl")}
          >
            <CommandHighlightObserver onHighlight={onHighlight} />
            <CommandInput
              ref={searchInputRef}
              aria-label={
                scopeLabel ? `Search ${scopeLabel}` : "Search, go, or add"
              }
              placeholder={
                scopeLabel ? `Search ${scopeLabel}…` : "Search, go, or add…"
              }
              value={search}
              onValueChange={handleSearchChange}
              onPaste={handleSearchPaste}
              onKeyDown={(event) => {
                if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
                  if (hasSearch) {
                    event.preventDefault();
                    seeAll();
                  }
                  return;
                }
                if (event.key === "Tab" && (hasSearch || searchScope)) {
                  event.preventDefault();
                  cycleScope(event.shiftKey ? -1 : 1);
                  return;
                }
                if (
                  event.key === "Backspace" &&
                  search.length === 0 &&
                  searchScope
                ) {
                  event.preventDefault();
                  clearSearchScope();
                }
              }}
              startAdornment={
                searchScope && scopeLabel ? (
                  <Badge
                    variant="secondary"
                    render={
                      <button
                        type="button"
                        aria-label={`Clear ${scopeLabel} scope`}
                        onClick={clearSearchScope}
                      />
                    }
                  >
                    {scopeLabel}
                    <CloseIcon data-icon="inline-end" />
                  </Badge>
                ) : undefined
              }
              endAdornment={
                isRefreshing || hasSearch ? (
                  <div className="flex items-center gap-1.5">
                    {isRefreshing ? (
                      <Spinner
                        aria-label="Updating search results"
                        className="size-3.5 text-muted-foreground"
                      />
                    ) : null}
                    {hasSearch ? (
                      <button
                        type="button"
                        aria-label="Clear search"
                        onClick={() => {
                          setSearch("");
                          searchInputRef.current?.focus();
                        }}
                        className="inline-flex size-6 items-center justify-center rounded-sm text-muted-foreground hover:bg-well hover:text-foreground"
                      >
                        <CloseIcon className="size-3.5" />
                      </button>
                    ) : null}
                  </div>
                ) : undefined
              }
            />

            {hasSearch || searchScope ? (
              <SearchScopeStrip
                active={searchScope}
                counts={scopeCounts}
                maxVisible={7}
                onSelect={(next) => {
                  setSearchScope(next);
                  searchInputRef.current?.focus();
                }}
                className="border-b border-border"
              />
            ) : null}

            <div
              className={cn(
                showSplitView &&
                  "grid grid-cols-1 md:grid-cols-[minmax(0,1.35fr)_minmax(0,1fr)]",
              )}
            >
              <CommandList
                className={cn(showSplitView ? "max-h-[26rem]" : "max-h-96")}
              >
                {quickAdd && (
                  <QuickAddDraftGroup
                    draft={quickAdd}
                    onOpenEditor={openDraftEditor}
                    onFindWhere={findWhere}
                    onDropReceipt={() => goToPage("/images", { upload: true })}
                    onNavigate={() => setOpen(false)}
                  />
                )}
                {slashCommands && (
                  <SlashCommandGroup
                    commands={slashCommands}
                    onFill={fillSearch}
                  />
                )}

                {conversion && (
                  <CommandGroup heading="Conversion">
                    <CommandItem
                      value={`conversion-${search}`}
                      onSelect={() =>
                        goToEntity("ingredient", conversion.ingredientShortcode)
                      }
                      className="flex items-center gap-2"
                    >
                      <EqualsIcon className="size-4 shrink-0 text-primary" />
                      <span className="min-w-0 flex-1">
                        <span className="block truncate font-mono text-sm font-semibold tabular-nums">
                          {conversion.input} {conversion.ingredientName} ={" "}
                          {conversion.result}
                        </span>
                        {conversion.pricedBy && (
                          <span className="block truncate text-xs text-muted-foreground">
                            {conversion.pricedBy}
                          </span>
                        )}
                      </span>
                      {conversion.cost && (
                        <span className="ml-auto shrink-0 font-mono text-xs text-muted-foreground tabular-nums">
                          ≈ {conversion.cost}
                        </span>
                      )}
                    </CommandItem>
                  </CommandGroup>
                )}

                {isLoading && (
                  <output className="flex items-center justify-center gap-2 py-8 text-xs text-muted-foreground">
                    <Spinner /> Searching…
                  </output>
                )}

                {isEmpty &&
                  pages.length === 0 &&
                  !isLoading &&
                  !parsedShortcode && (
                    <output className="block space-y-2 py-8 text-center text-xs text-muted-foreground">
                      <p>
                        {scopeLabel
                          ? `No ${scopeLabel.toLocaleLowerCase()} matched "${trimmedSearch}".`
                          : `No matches for "${trimmedSearch}".`}
                      </p>
                      {searchScope ? (
                        <button
                          type="button"
                          onClick={clearSearchScope}
                          className="text-primary underline underline-offset-3 hover:text-primary/80"
                        >
                          Search all types
                        </button>
                      ) : null}
                    </output>
                  )}

                {searchScope && !hasSearch && (
                  <output className="block py-6 text-center text-xs/relaxed text-muted-foreground">
                    Type to search {scopeLabel}.
                  </output>
                )}

                <ShortcodeCommandItems
                  actions={entityActions}
                  record={shortcodeRecord}
                  isPending={shortcodePending}
                  onClose={() => setOpen(false)}
                  onGoToShortcode={goToShortcode}
                  parsedShortcode={parsedShortcode}
                />

                <SearchResultsList
                  error={error}
                  hasResults={hasResults}
                  isDevtoolsVisible={isDevtoolsVisible}
                  isLoading={isLoading}
                  onSelectResult={goToSearchResult}
                  results={results}
                  retry={retry}
                  scopeLabel={scopeLabel}
                />

                {hasRelatedResults ? (
                  <CommandGroup
                    heading={`Related by meaning (${relatedResults.length})`}
                  >
                    {relatedResults.map((group) => (
                      <UnifiedSearchRow
                        key={`related-${group.key}`}
                        group={group}
                        isDevtoolsVisible={isDevtoolsVisible}
                        onSelect={goToSearchResult}
                      />
                    ))}
                  </CommandGroup>
                ) : isRelatedLoading && !isLoading && !hasResults ? (
                  <output className="flex items-center justify-center gap-2 py-6 text-xs text-muted-foreground">
                    <Spinner /> Checking related matches…
                  </output>
                ) : null}

                {(relatedError || relatedStatus === "unavailable") && (
                  <div className="px-2 py-1.5">
                    <PaletteSearchNotice
                      title="Related matches"
                      error={relatedError}
                      onRetry={retryRelated}
                    />
                  </div>
                )}
                {media.photosError || media.photosStatus === "unavailable" ? (
                  <div className="px-2 py-1.5">
                    <PaletteSearchNotice
                      title="Photo search"
                      error={media.photosError}
                      reason={media.photosReason}
                      detail={media.photosDetail}
                      onRetry={media.refetchPhotos}
                    />
                  </div>
                ) : similarPhotos.length > 0 ? (
                  <CommandGroup heading="Similar images">
                    <CommandItem
                      value="toggle:similar-images"
                      aria-expanded={showSimilarPhotos}
                      onSelect={() => setShowSimilarPhotos((value) => !value)}
                    >
                      {showSimilarPhotos ? "Hide" : "Explore"} similar images (
                      {similarPhotos.length}{" "}
                      {similarPhotos.length === 1
                        ? "suggestion"
                        : "suggestions"}
                      )
                    </CommandItem>
                    {showSimilarPhotos &&
                      similarPhotos.map((photo) => (
                        <CommandItem
                          key={photo.id}
                          value={`photo-${photo.id}`}
                          onSelect={() => goToSearchResult(photo)}
                        >
                          <SearchResultMedia item={photo} />
                          <span className="min-w-0 flex-1 truncate">
                            {photo.title}
                          </span>
                          <SearchShortcode item={photo} />
                        </CommandItem>
                      ))}
                  </CommandGroup>
                ) : null}

                {media.documentsError ||
                media.documentsStatus === "unavailable" ? (
                  <div className="px-2 py-1.5">
                    <PaletteSearchNotice
                      title="PDF document search"
                      error={media.documentsError}
                      detail={media.documentsDetail}
                      onRetry={media.refetchDocuments}
                    />
                  </div>
                ) : media.documents.length > 0 ? (
                  <CommandGroup heading="Documents">
                    {media.documents.map((doc) => (
                      <CommandItem
                        key={doc.id}
                        value={`pdf-${doc.id}`}
                        onSelect={() => goToEntity("image", doc.id)}
                      >
                        <div className="min-w-0 flex-1">
                          <div className="truncate font-medium">
                            {doc.filename}
                          </div>
                          <p className="truncate text-xs text-muted-foreground">
                            {doc.snippet}
                          </p>
                        </div>
                      </CommandItem>
                    ))}
                  </CommandGroup>
                ) : null}

                <MatchingQuickActions
                  actions={filteredActions}
                  hasResults={hasResults}
                  hasSearch={hasSearch}
                  isLoading={isLoading}
                  onGoToPage={goToPage}
                />

                <MatchingPages pages={pages} onGoToPage={goToPage} />

                {!hasSearch && !searchScope && recentRecords.length > 0 && (
                  <CommandGroup heading="Recent records">
                    {recentRecords.map((item) => (
                      <CommandItem
                        key={item.id}
                        value={`recent:${item.entityKind}:${item.id}`}
                        onSelect={() => goToSearchResult(item)}
                      >
                        <span className="min-w-0 flex-1 truncate">
                          {item.title}
                        </span>
                        <span className="text-xs text-muted-foreground">
                          {entities[item.entityKind].label}
                        </span>
                      </CommandItem>
                    ))}
                    <CommandItem
                      value="recent:clear"
                      onSelect={() => setRecentRecords([])}
                      className="text-xs text-muted-foreground"
                    >
                      Clear recent records
                    </CommandItem>
                  </CommandGroup>
                )}
                <DefaultCommandMenu
                  onFill={fillSearch}
                  recentPages={recentPages}
                  filteredActions={filteredActions}
                  hasSearch={hasSearch}
                  isLoading={isLoading}
                  onGoToPage={goToPage}
                  searchScope={searchScope}
                />
              </CommandList>

              {showSplitView ? (
                <CommandSearchPreviewPane
                  results={results}
                  relatedResults={relatedResults}
                  onSelect={goToSearchResult}
                />
              ) : null}
            </div>

            <div className="flex items-center justify-between gap-3 border-t border-border bg-well/20 px-3 py-1.5 text-2xs text-muted-foreground">
              {hasSearch ? (
                <button
                  type="button"
                  onClick={seeAll}
                  className="inline-flex min-w-0 items-center gap-1.5 truncate font-medium text-foreground hover:text-primary"
                >
                  <SearchIcon className="size-3.5 shrink-0" />
                  <span className="truncate">
                    See all results for &ldquo;{trimmedSearch}&rdquo;
                  </span>
                  <Kbd className="border border-border bg-sheet font-mono">
                    ⌘↵
                  </Kbd>
                </button>
              ) : (
                <span>
                  Paste a shortcode (PRD-, LOC-, RCP-…) to jump directly
                </span>
              )}
              <div className="hidden shrink-0 items-center gap-3 sm:flex">
                <span className="inline-flex items-center gap-1">
                  <Kbd className="h-4 min-w-4 font-mono">↑↓</Kbd> Move
                </span>
                <span className="inline-flex items-center gap-1">
                  <Kbd className="h-4 min-w-4 font-mono">↵</Kbd> Open
                </span>
                {hasSearch || searchScope ? (
                  <span className="inline-flex items-center gap-1">
                    <Kbd className="h-4 min-w-4 font-mono">Tab</Kbd> Scope
                  </span>
                ) : null}
                <span className="inline-flex items-center gap-1">
                  <Kbd className="h-4 min-w-4 font-mono">Esc</Kbd> Close
                </span>
              </div>
            </div>
          </CommandDialog>
        )}
      </EntityPaletteActionsHost>
      {draftEditor ? (
        <EntityEditDialog
          open
          onOpenChange={(next) => {
            if (!next) setDraftEditor(null);
          }}
          request={draftEditor}
        />
      ) : null}
    </>
  );
}

function ShortcodeCommandItems({
  actions,
  record,
  isPending,
  onClose,
  onGoToShortcode,
  parsedShortcode,
}: {
  actions: PaletteAction[];
  /** The typed record, where this menu reads it. */
  record?: EntityActionRow;
  isPending: boolean;
  onClose: () => void;
  onGoToShortcode: () => void;
  parsedShortcode: ParsedShortcode | null;
}) {
  if (!parsedShortcode || !isBrowserRoutedEntity(parsedShortcode.type)) {
    return null;
  }

  return (
    <>
      <CommandGroup heading="Go to">
        <CommandItem
          value={`shortcode:${parsedShortcode.shortcode}`}
          onSelect={onGoToShortcode}
          className="flex items-center gap-2"
        >
          <EntityIcon entity={parsedShortcode.type} className="size-4" />
          <span>
            Go to {record?.name ?? entities[parsedShortcode.type].label}
          </span>
          <span className="ml-auto font-mono text-xs text-muted-foreground">
            {/* oxlint-disable-next-line cubby/no-raw-entity-shortcode -- the row is already the record's navigation target. */}
            {parsedShortcode.shortcode}
          </span>
        </CommandItem>
      </CommandGroup>
      <EntityPaletteActionGroup
        actions={actions}
        shortcode={parsedShortcode.shortcode}
        record={record}
        isPending={isPending}
        onRun={onClose}
      />
    </>
  );
}

function MatchingQuickActions({
  actions,
  hasResults,
  hasSearch,
  isLoading,
  onGoToPage,
}: {
  actions: ActionItem[];
  hasResults: boolean;
  hasSearch: boolean;
  isLoading: boolean;
  onGoToPage: GoToPage;
}) {
  if (!hasSearch || actions.length === 0 || isLoading) return null;

  return (
    <>
      {hasResults && <CommandSeparator />}
      <QuickActionItems actions={actions} onGoToPage={onGoToPage} />
    </>
  );
}

function matchingPages(search: string): RoutedNavItem[] {
  const needle = search.trim().toLocaleLowerCase();
  if (!needle) return [];
  return goToLeaves.filter((leaf) =>
    [leaf.label, ...(leaf.aliases ?? [])].some((name) =>
      name.toLocaleLowerCase().includes(needle),
    ),
  );
}

function MatchingPages({
  pages,
  onGoToPage,
}: {
  pages: readonly RoutedNavItem[];
  onGoToPage: GoToPage;
}) {
  if (pages.length === 0) return null;
  return (
    <>
      <CommandSeparator />
      <CommandGroup heading="Go to">
        {pages.map((leaf) => (
          <CommandItem
            key={commandPagePath(leaf)}
            value={`page:${commandPagePath(leaf)}`}
            onSelect={() => onGoToPage(leaf.to, leaf.search)}
          >
            <leaf.icon className="size-4" />
            <span>{commandPageLabel(leaf, goToLeaves)}</span>
          </CommandItem>
        ))}
      </CommandGroup>
    </>
  );
}

function SearchResultsList({
  error,
  hasResults,
  isDevtoolsVisible,
  isLoading,
  onSelectResult,
  results,
  retry,
  scopeLabel,
}: {
  error: unknown;
  hasResults: boolean;
  isDevtoolsVisible: boolean;
  isLoading: boolean;
  onSelectResult: (item: SearchDestination) => void;
  results: SearchResultGroup[] | undefined;
  retry: () => void;
  scopeLabel: string | null;
}) {
  if (error && !isLoading) {
    return (
      <PaletteSearchNotice
        title="Search results"
        error={error}
        onRetry={retry}
      />
    );
  }
  if (!hasResults || isLoading || !results) return null;

  const visibleResults = unfoldSearchGroupsForCommandMenu(results);

  return (
    <CommandGroup
      heading={
        scopeLabel
          ? `${scopeLabel} (${visibleResults.length})`
          : `Best matches (${visibleResults.length})`
      }
    >
      {visibleResults.map((group) => (
        <UnifiedSearchRow
          key={group.key}
          group={group}
          isDevtoolsVisible={isDevtoolsVisible}
          onSelect={onSelectResult}
        />
      ))}
    </CommandGroup>
  );
}

/**
 * Every search result shares one leading edge (32 px media), two-line
 * scannable hierarchy with match highlighting, and a single trailing metric.
 */
function UnifiedSearchRow({
  group,
  isDevtoolsVisible,
  onSelect,
}: {
  group: SearchResultGroup;
  isDevtoolsVisible: boolean;
  onSelect: (item: SearchDestination) => void;
}) {
  const item = group.primary;
  const matchHit = group.kind === "product" ? group.bestMatch : group.primary;
  const entityLabel = entities[item.entityKind].label;
  const contextText = formatSearchContextText(
    [
      item.typeHint,
      searchHitContext(item),
      group.kind === "product"
        ? productFamilySummary(group)
        : group.linkedProduct && `For ${group.linkedProduct.title}`,
    ]
      .filter(Boolean)
      .join(" · "),
  );
  const snippet = getSearchMatchSnippet(matchHit, true);

  return (
    <CommandItem
      value={searchGroupItemValue(group)}
      onSelect={() => onSelect(item)}
      className="items-center gap-2.5 py-2"
    >
      <SearchResultMedia item={item} />
      <div className="min-w-0 flex-1">
        <div className="truncate text-sm font-medium text-foreground">
          <HighlightMatch text={item.title} terms={matchHit.matchTerms} />
        </div>
        <div className="truncate text-xs text-muted-foreground">
          <span>{entityLabel}</span>
          {contextText && (
            <>
              {" "}
              ·{" "}
              <HighlightMatch text={contextText} terms={matchHit.matchTerms} />
            </>
          )}
        </div>
        {snippet && (
          <div className="truncate text-xs text-muted-foreground">
            <MatchSnippet snippet={snippet} />
          </div>
        )}
        {isDevtoolsVisible ? (
          <div
            className="truncate text-2xs text-muted-foreground"
            title={matchHit.matchReason}
          >
            {getSearchMatchText(matchHit)}
          </div>
        ) : null}
      </div>
      <SearchFacts item={item} compact />
      <SearchShortcode item={item} className="md:hidden" />
    </CommandItem>
  );
}

function DefaultCommandMenu({
  onFill,
  filteredActions,
  hasSearch,
  isLoading,
  onGoToPage,
  recentPages,
  searchScope,
}: {
  filteredActions: ActionItem[];
  hasSearch: boolean;
  isLoading: boolean;
  onFill: (text: string) => void;
  onGoToPage: GoToPage;
  recentPages: readonly string[];
  searchScope: SearchableEntity | null;
}) {
  if (hasSearch || searchScope || isLoading) return null;
  const recentLeaves = recentCommandPages(goToLeaves, recentPages);
  const recentPaths = new Set(recentLeaves.map(commandPagePath));

  return (
    <>
      {recentLeaves.length > 0 && (
        <>
          <CommandGroup heading="Recent">
            {recentLeaves.map((leaf) => (
              <CommandItem
                key={commandPagePath(leaf)}
                value={`page:${commandPagePath(leaf)}`}
                onSelect={() => onGoToPage(leaf.to, leaf.search)}
              >
                <leaf.icon className="size-4" />
                <span>{commandPageLabel(leaf, goToLeaves)}</span>
              </CommandItem>
            ))}
          </CommandGroup>
          <CommandSeparator />
        </>
      )}
      <QuickAddExamples onFill={onFill} />
      <CommandSeparator />
      <QuickActionItems actions={filteredActions} onGoToPage={onGoToPage} />
      <CommandSeparator />
      <CommandGroup heading="Go to">
        {goToLeaves
          .filter((leaf) => !recentPaths.has(commandPagePath(leaf)))
          .map((leaf) => (
            <CommandItem
              key={commandPagePath(leaf)}
              value={`page:${commandPagePath(leaf)}`}
              onSelect={() => onGoToPage(leaf.to, leaf.search)}
            >
              <leaf.icon className="size-4" />
              <span>{commandPageLabel(leaf, goToLeaves)}</span>
            </CommandItem>
          ))}
      </CommandGroup>
    </>
  );
}

function QuickActionItems({
  actions,
  onGoToPage,
}: {
  actions: ActionItem[];
  onGoToPage: GoToPage;
}) {
  return (
    <CommandGroup heading="Quick actions">
      {actions.map((action) => (
        <CommandItem
          key={action.id}
          value={`action:${action.id}`}
          onSelect={() => onGoToPage(action.path, action.search)}
        >
          <action.icon className="size-4" />
          <span>{action.name}</span>
        </CommandItem>
      ))}
    </CommandGroup>
  );
}
