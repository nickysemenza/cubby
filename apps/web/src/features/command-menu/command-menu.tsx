import type {
  SearchableEntity,
  SearchDestination,
  SearchResultGroup,
} from "@cubby/schemas/search";
import { type ParsedShortcode, parseShortcode } from "@cubby/shared";
import { EqualsIcon } from "@phosphor-icons/react/dist/csr/Equals";
import { GearIcon } from "@phosphor-icons/react/dist/csr/Gear";
import { MagnifyingGlassIcon } from "@phosphor-icons/react/dist/csr/MagnifyingGlass";
import { XIcon } from "@phosphor-icons/react/dist/csr/X";
import { useQuery } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { cn } from "cn";
import * as React from "react";
import { z } from "zod";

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
import {
  SearchFacts,
  SearchShortcode,
} from "~/entity/presentation/search-facts";
import { ErrorDisplay } from "~/ui/feedback/error-display";
import { useDebug } from "~/ui/hooks/use-debug";
import { useLocalStorage } from "~/ui/hooks/use-local-storage";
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
import { Badge } from "~/ui/reui/badge";

import { completeNavLeaves } from "../../entity/navigation/nav-items";
import type { NavItem } from "../../entity/navigation/nav-items";
import {
  formatSearchContextText,
  getSearchMatchText,
  getSearchResultRoute,
  HighlightMatch,
  MatchSnippet,
  SearchResultMedia,
  searchHitContext,
} from "../../entity/presentation/search-utils";
import { installFeatures } from "../registry";
import { productFamilySummary } from "../search/product-family";
import { recordCommandMenuOpened } from "./command-menu-loader";
import {
  EntityPaletteActionGroup,
  EntityPaletteActionsHost,
  type PaletteAction,
} from "./entity-palette-actions";
import { parsePastedShortcode } from "./pasted-shortcode";
import { quickActions } from "./quick-actions";
import type { QuickAction } from "./quick-actions";
import { parseQuickAdd } from "./quick-add";
import { QuickAddDraftGroup, QuickAddExamples } from "./quick-add-draft";
import {
  CommandSearchPreviewPane,
  searchGroupItemValue,
} from "./search-preview-pane";
import { parseCommandSearchScope } from "./search-scope";
import { useConversionAnswer } from "./use-conversion-answer";
import { useGlobalSearch } from "./use-global-search";

// The palette opens on public pages too, outside the authenticated route chunk
// that otherwise installs the feature registry; its entity actions read it.
installFeatures();

const quickActionPaths = new Set(quickActions.map((action) => action.path));
type RoutedNavItem = NavItem & { to: string };
const hasRoutedPath = (leaf: NavItem): leaf is RoutedNavItem =>
  typeof leaf.to === "string";
const RECENT_PAGE_LIMIT = 5;
const recentPagesSchema = z.array(z.string());
const noRecentPages: string[] = [];
const goToLeaves = completeNavLeaves.filter(
  (leaf): leaf is RoutedNavItem =>
    hasRoutedPath(leaf) &&
    leaf.to !== "/settings" &&
    !quickActionPaths.has(leaf.to),
);

const PRIMARY_SCOPE_CHIPS: readonly SearchableEntity[] = [
  "product",
  "recipe",
  "ingredient",
  "plant",
  "purchase",
  "location",
  "task",
];

interface GlobalCommandMenuProps {
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
}

type GoToPage = (path: string, searchParams?: { create: true }) => void;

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
  const shortcodeName =
    parsedShortcode?.type === "location"
      ? locationQuery.data?.name
      : parsedShortcode?.type === "product"
        ? productQuery.data?.name
        : parsedShortcode?.type === "recipe"
          ? recipeQuery.data?.name
          : undefined;

  return { parsedShortcode, shortcodeName };
}

export function GlobalCommandMenu({
  open: externalOpen,
  onOpenChange: externalOnOpenChange,
}: GlobalCommandMenuProps = {}) {
  const [internalOpen, setInternalOpen] = React.useState(false);
  const open = externalOpen ?? internalOpen;
  const setOpen = externalOnOpenChange ?? setInternalOpen;
  const [search, setSearch] = React.useState("");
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
    media,
    filteredActions,
    isLoading,
    isRefreshing,
    isEmpty,
    error,
    retry,
  } = useGlobalSearch(search, searchScope ?? undefined);
  const conversion = useConversionAnswer(searchScope ? "" : search);
  const { parsedShortcode, shortcodeName } = useShortcodePreview(
    search,
    searchScope,
  );

  const navigateToShortcode = (target: ParsedShortcode) => {
    if (!isBrowserRoutedEntity(target.type)) return;
    navigate({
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
      navigate({
        to: entity.routes.detail,
        params: entityDetailParams(shortcode),
      });
      setOpen(false);
    }
  };

  const goToSearchResult = (item: SearchDestination) => {
    navigate(getSearchResultRoute(item));
    setOpen(false);
  };

  const [recentPages, setRecentPages] = useLocalStorage(
    "command-menu:recent-pages",
    recentPagesSchema,
    noRecentPages,
  );
  const goToPage: GoToPage = (path, searchParams) => {
    setRecentPages((recent) =>
      [path, ...recent.filter((item) => item !== path)].slice(
        0,
        RECENT_PAGE_LIMIT,
      ),
    );
    navigate({
      to: path,
      search: searchParams ? { ...searchParams } : undefined,
    });
    setOpen(false);
  };

  const trimmedSearch = search.trim();
  const hasSearch = trimmedSearch.length > 0;
  const quickAdd = searchScope ? null : parseQuickAdd(search);
  const pages = searchScope || quickAdd ? [] : matchingPages(search);
  const hasResults = (results?.length ?? 0) > 0;
  const scopeLabel = searchScope ? entities[searchScope].pluralLabel : null;
  const showSplitView = hasSearch && !quickAdd && !parsedShortcode;

  const visibleScopes = React.useMemo<readonly (SearchableEntity | null)[]>(
    () =>
      searchScope && !PRIMARY_SCOPE_CHIPS.includes(searchScope)
        ? [null, ...PRIMARY_SCOPE_CHIPS, searchScope]
        : [null, ...PRIMARY_SCOPE_CHIPS],
    [searchScope],
  );

  const cycleScope = (direction: 1 | -1) => {
    const currentIndex = visibleScopes.indexOf(searchScope);
    const nextIndex =
      (currentIndex + direction + visibleScopes.length) % visibleScopes.length;
    setSearchScope(visibleScopes[nextIndex] ?? null);
    searchInputRef.current?.focus();
  };

  const seeAll = () => {
    if (!hasSearch) return;
    navigate({
      to: "/search",
      search: { q: trimmedSearch, type: searchScope ?? undefined },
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

  const scopeCounts = React.useMemo(() => {
    if (searchScope !== null || !results) return null;
    const counts = new Map<SearchableEntity, number>();
    for (const group of results) {
      const kind = group.primary.entityKind;
      counts.set(kind, (counts.get(kind) ?? 0) + 1);
    }
    return counts;
  }, [results, searchScope]);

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
            <CommandInput
              ref={searchInputRef}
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
                    <XIcon data-icon="inline-end" />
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
                        className="inline-flex size-6 items-center justify-center rounded-sm text-muted-foreground hover:bg-muted hover:text-foreground"
                      >
                        <XIcon className="size-3.5" />
                      </button>
                    ) : null}
                  </div>
                ) : undefined
              }
            />

            {hasSearch || searchScope ? (
              <ScopeFilterStrip
                scopes={visibleScopes}
                active={searchScope}
                counts={scopeCounts}
                onSelect={(next) => {
                  setSearchScope(next);
                  searchInputRef.current?.focus();
                }}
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
                      <span className="truncate font-mono text-sm font-semibold tabular-nums">
                        {conversion.input} {conversion.ingredientName} ={" "}
                        {conversion.result}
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
                  name={shortcodeName}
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

                {media.photos.length > 0 && (
                  <CommandGroup heading="Photos">
                    {media.photos.map((photo) => (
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
                )}

                {media.documents.length > 0 && (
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
                )}

                <MatchingQuickActions
                  actions={filteredActions}
                  hasResults={hasResults}
                  hasSearch={hasSearch}
                  isLoading={isLoading}
                  onGoToPage={goToPage}
                />

                <MatchingPages pages={pages} onGoToPage={goToPage} />

                <DefaultCommandMenu
                  onFill={fillSearch}
                  recentPages={recentPages}
                  filteredActions={filteredActions}
                  hasSearch={hasSearch}
                  isLoading={isLoading}
                  navigate={navigate}
                  onClose={() => setOpen(false)}
                  onGoToPage={goToPage}
                  searchScope={searchScope}
                />
              </CommandList>

              {showSplitView ? (
                <CommandSearchPreviewPane
                  results={results}
                  onSelect={goToSearchResult}
                />
              ) : null}
            </div>

            <div className="flex items-center justify-between gap-3 border-t border-border bg-muted/20 px-3 py-1.5 text-2xs text-muted-foreground">
              {hasSearch ? (
                <button
                  type="button"
                  onClick={seeAll}
                  className="inline-flex min-w-0 items-center gap-1.5 truncate font-medium text-foreground hover:text-primary"
                >
                  <MagnifyingGlassIcon className="size-3.5 shrink-0" />
                  <span className="truncate">
                    See all results for &ldquo;{trimmedSearch}&rdquo;
                  </span>
                  <Kbd className="border border-border bg-card font-mono">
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

function ScopeFilterStrip({
  scopes,
  active,
  counts,
  onSelect,
}: {
  scopes: readonly (SearchableEntity | null)[];
  active: SearchableEntity | null;
  counts: ReadonlyMap<SearchableEntity, number> | null;
  onSelect: (scope: SearchableEntity | null) => void;
}) {
  return (
    <fieldset
      aria-label="Filter search by type"
      className="flex items-center gap-1 overflow-x-auto border-b border-border px-2 py-1.5"
    >
      {scopes.map((scope) => {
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
    </fieldset>
  );
}

function ShortcodeCommandItems({
  actions,
  name,
  onClose,
  onGoToShortcode,
  parsedShortcode,
}: {
  actions: PaletteAction[];
  name?: string | null;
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
          onSelect={onGoToShortcode}
          className="flex items-center gap-2"
        >
          <EntityIcon entity={parsedShortcode.type} className="size-4" />
          <span>Go to {name ?? entities[parsedShortcode.type].label}</span>
          <span className="ml-auto font-mono text-xs text-muted-foreground">
            {parsedShortcode.shortcode}
          </span>
        </CommandItem>
      </CommandGroup>
      <EntityPaletteActionGroup
        actions={actions}
        shortcode={parsedShortcode.shortcode}
        name={name}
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
  actions: QuickAction[];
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
            key={leaf.to}
            value={`page ${leaf.label}`}
            onSelect={() => onGoToPage(leaf.to)}
          >
            <leaf.icon className="size-4" />
            <span>{leaf.label}</span>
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
      <CommandGroup heading="Search unavailable">
        <div className="px-2 py-1.5">
          <ErrorDisplay error={error} title="search results" onRetry={retry} />
        </div>
      </CommandGroup>
    );
  }
  if (!hasResults || isLoading || !results) return null;

  return (
    <CommandGroup
      heading={
        scopeLabel
          ? `${scopeLabel} (${results.length})`
          : `Best matches (${results.length})`
      }
    >
      {results.map((group) => (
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
  const rawContext =
    group.kind === "product"
      ? [item.facts.join(" · "), productFamilySummary(group)]
          .filter(Boolean)
          .join(" · ")
      : [
          searchHitContext(item),
          group.linkedProduct ? `For ${group.linkedProduct.title}` : null,
        ]
          .filter(Boolean)
          .join(" · ");
  const contextText = rawContext ? formatSearchContextText(rawContext) : null;
  const showSnippet =
    Boolean(matchHit.matchSnippet) && matchHit.matchField === "body";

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
          {showSnippet && matchHit.matchSnippet ? (
            <>
              {" · "}
              <MatchSnippet snippet={matchHit.matchSnippet} />
            </>
          ) : contextText ? (
            <>
              {" · "}
              <HighlightMatch text={contextText} terms={matchHit.matchTerms} />
            </>
          ) : null}
        </div>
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
  navigate,
  onClose,
  onGoToPage,
  recentPages,
  searchScope,
}: {
  filteredActions: QuickAction[];
  hasSearch: boolean;
  isLoading: boolean;
  navigate: ReturnType<typeof useNavigate>;
  onClose: () => void;
  onFill: (text: string) => void;
  onGoToPage: GoToPage;
  recentPages: readonly string[];
  searchScope: SearchableEntity | null;
}) {
  if (hasSearch || searchScope || isLoading) return null;
  const recentLeaves = recentPages.flatMap((path) => {
    const leaf = goToLeaves.find((item) => item.to === path);
    return leaf ? [leaf] : [];
  });

  return (
    <>
      {recentLeaves.length > 0 && (
        <>
          <CommandGroup heading="Recent">
            {recentLeaves.map((leaf) => (
              <CommandItem
                key={leaf.to}
                value={`recent ${leaf.label}`}
                onSelect={() => onGoToPage(leaf.to)}
              >
                <leaf.icon className="size-4" />
                <span>{leaf.label}</span>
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
        {goToLeaves.map((leaf) => (
          <CommandItem key={leaf.to} onSelect={() => onGoToPage(leaf.to)}>
            <leaf.icon className="size-4" />
            <span>{leaf.label}</span>
          </CommandItem>
        ))}
      </CommandGroup>
      <CommandSeparator />
      <CommandGroup heading="Settings">
        <CommandItem
          onSelect={() => {
            navigate({ to: "/settings" });
            onClose();
          }}
        >
          <GearIcon className="size-4" />
          <span>Settings</span>
        </CommandItem>
      </CommandGroup>
    </>
  );
}

function QuickActionItems({
  actions,
  onGoToPage,
}: {
  actions: QuickAction[];
  onGoToPage: GoToPage;
}) {
  return (
    <CommandGroup heading="Quick actions">
      {actions.map((action) => (
        <CommandItem
          key={action.id}
          onSelect={() => onGoToPage(action.path, action.search)}
        >
          <action.icon className="size-4" />
          <span>{action.name}</span>
        </CommandItem>
      ))}
    </CommandGroup>
  );
}
