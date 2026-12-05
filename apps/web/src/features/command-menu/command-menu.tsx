import type {
  SearchableEntity,
  SearchDestination,
  SearchResultGroup,
} from "@cubby/schemas/search";
import { type ParsedShortcode, parseShortcode } from "@cubby/shared";
import { EqualsIcon } from "@phosphor-icons/react/dist/csr/Equals";
import { EyeIcon } from "@phosphor-icons/react/dist/csr/Eye";
import { GearIcon } from "@phosphor-icons/react/dist/csr/Gear";
import { MagnifyingGlassIcon } from "@phosphor-icons/react/dist/csr/MagnifyingGlass";
import { XIcon } from "@phosphor-icons/react/dist/csr/X";
import { useQuery } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { useCommandState } from "cmdk";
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
import { useMachineryLens } from "~/ui/hooks/use-machinery-lens";
import {
  CommandDialog,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
  CommandSeparator,
} from "~/ui/primitives/command";
import { Spinner } from "~/ui/primitives/spinner";
import { Badge } from "~/ui/reui/badge";

import { completeNavLeaves } from "../../entity/navigation/nav-items";
import type { NavItem } from "../../entity/navigation/nav-items";
import {
  getSearchMatchText,
  getSearchResultRoute,
  SearchResultMedia,
  searchHitContext,
} from "../../entity/presentation/search-utils";
import { installFeatures } from "../registry";
import {
  type ExpandedFamilies,
  ProductFamilyChildContent,
  productFamilyChildren,
  productFamilyHasChildren,
  ProductFamilyRegion,
  type ProductSearchGroup,
  productFamilySummary,
  ProductFamilyToggle,
  useExpandedFamilies,
} from "../search/product-family";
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
import { parseCommandSearchScope } from "./search-scope";
import { useConversionAnswer } from "./use-conversion-answer";
import { useGlobalSearch } from "./use-global-search";

// The palette opens on public pages too, outside the authenticated route chunk
// that otherwise installs the feature registry; its entity actions read it.
installFeatures();

/**
 * "Go to" destinations — every authed navbar leaf, so the palette covers the
 * whole navbar and stays in sync with it. Drops leaves already surfaced by
 * Quick Actions (Scan UPC, Labels, Problems) or the dedicated Settings group,
 * so nothing appears twice in the browse state.
 */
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

interface GlobalCommandMenuProps {
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
}

type GoToPage = (path: string, searchParams?: { create: true }) => void;
type CommandMenuNavigate = ReturnType<typeof useNavigate>;

/**
 * The preview is deliberately limited to the legacy shortcode routes. A
 * scoped query is literal search text, while an exact pasted shortcode still
 * takes the direct navigation path below.
 */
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

  // Use external control if provided, otherwise use internal state
  const open = externalOpen ?? internalOpen;
  const setOpen = externalOnOpenChange ?? setInternalOpen;
  const [search, setSearch] = React.useState("");
  const [searchScope, setSearchScope] = React.useState<SearchableEntity | null>(
    null,
  );
  const searchInputRef = React.useRef<HTMLInputElement>(null);
  // A quick-add draft's editor outlives the palette: the palette closes and
  // the member confirms (or cancels) the seeded draft there.
  const [draftEditor, setDraftEditor] =
    React.useState<EntityEditDialogRequest | null>(null);
  const navigate = useNavigate();
  const { isDevtoolsVisible } = useDebug();

  React.useEffect(() => {
    if (open) recordCommandMenuOpened();
  }, [open]);

  const { results, media, filteredActions, isLoading, isEmpty, error, retry } =
    useGlobalSearch(search, searchScope ?? undefined);
  const families = useExpandedFamilies();
  const { collapseAll } = families;
  React.useEffect(() => collapseAll(), [collapseAll, search]);

  // cmdk keeps focus in the input, so a family's arrow-key disclosure is read
  // from the input against the selected item; an item's own key handler
  // never fires.
  const discloseSelectedFamily = (selectedValue: string, expand: boolean) => {
    const group = results?.find(
      (candidate): candidate is ProductSearchGroup =>
        candidate.kind === "product" &&
        familyItemValue(candidate) === selectedValue &&
        productFamilyHasChildren(candidate),
    );
    if (!group || families.isExpanded(group.key) === expand) return false;
    families.toggle(group.key, expand);
    return true;
  };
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

  // The ⌘K hotkey is owned by the app shell (__root.tsx) so the shortcut works
  // before this (lazily loaded) menu has mounted. Don't register it here too,
  // or it would double-toggle once mounted.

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

  // `search` carries an action's deep-link params (e.g. the tracker quick
  // captures' `{ create: true }`) — a query string on `path` would be treated
  // as part of the pathname.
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

  // Determine what to show based on search state
  const hasSearch = search.length > 0;
  const quickAdd = searchScope ? null : parseQuickAdd(search);
  const pages = searchScope || quickAdd ? [] : matchingPages(search);
  const hasResults = (results?.length ?? 0) > 0;
  const scopeLabel = searchScope ? entities[searchScope].pluralLabel : null;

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
            className="sm:max-w-2xl"
          >
            <CommandMenuInput
              clearSearchScope={clearSearchScope}
              onDisclose={discloseSelectedFamily}
              onPaste={handleSearchPaste}
              onSearchChange={handleSearchChange}
              search={search}
              searchInputRef={searchInputRef}
              searchScope={searchScope}
              scopeLabel={scopeLabel}
            />
            <CommandList className="max-h-96">
              <>
                {quickAdd && (
                  <QuickAddDraftGroup
                    draft={quickAdd}
                    onOpenEditor={openDraftEditor}
                    onFindWhere={findWhere}
                  />
                )}

                {/* Inline unit conversion — "250 g flour in cups" */}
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
                  <output className="flex items-center justify-center gap-2 py-6 text-xs text-muted-foreground">
                    <Spinner /> Searching…
                  </output>
                )}

                {/* Empty state */}
                {isEmpty &&
                  pages.length === 0 &&
                  !isLoading &&
                  !parsedShortcode && (
                    <output className="block py-6 text-center text-xs/relaxed text-muted-foreground">
                      {scopeLabel
                        ? `No ${scopeLabel.toLocaleLowerCase()} matched “${search}”.`
                        : "Nothing matched — try another word."}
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

                <SearchResults
                  error={error}
                  families={families}
                  hasResults={hasResults}
                  isDevtoolsVisible={isDevtoolsVisible}
                  isLoading={isLoading}
                  navigate={navigate}
                  onClose={() => setOpen(false)}
                  onSelectResult={goToSearchResult}
                  results={results}
                  retry={retry}
                  search={search}
                  searchScope={searchScope}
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
                        <span className="truncate">{photo.title}</span>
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
                        <div className="min-w-0">
                          <div className="truncate">{doc.filename}</div>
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

                <MachineryLensCommand
                  search={search}
                  onDone={() => setOpen(false)}
                />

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
              </>
            </CommandList>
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

function CommandMenuInput({
  clearSearchScope,
  onDisclose,
  onPaste,
  onSearchChange,
  search,
  searchInputRef,
  searchScope,
  scopeLabel,
}: {
  clearSearchScope: () => void;
  /** Expand or collapse the selected family; false leaves the key to the caret. */
  onDisclose: (selectedValue: string, expand: boolean) => boolean;
  onPaste: (event: React.ClipboardEvent<HTMLInputElement>) => void;
  onSearchChange: (value: string) => void;
  search: string;
  searchInputRef: React.RefObject<HTMLInputElement | null>;
  searchScope: SearchableEntity | null;
  scopeLabel: string | null;
}) {
  const hasScope = searchScope !== null && scopeLabel !== null;
  const selectedValue = useCommandState((state) => state.value);

  return (
    <CommandInput
      ref={searchInputRef}
      placeholder={scopeLabel ? `Search ${scopeLabel}…` : "Search, go, or add…"}
      value={search}
      onValueChange={onSearchChange}
      onPaste={onPaste}
      onKeyDown={(event) => {
        const input = event.currentTarget;
        // Disclosure owns the arrows only where they would not edit text: an
        // unmodified key, no IME composition (cmdk's own composition guard
        // runs after this handler), and a collapsed caret at the end.
        const atEnd =
          input.selectionStart === input.value.length &&
          input.selectionEnd === input.value.length;
        const modified =
          event.shiftKey || event.altKey || event.metaKey || event.ctrlKey;
        const composing =
          event.nativeEvent.isComposing || event.keyCode === 229;
        if (
          (event.key === "ArrowLeft" || event.key === "ArrowRight") &&
          atEnd &&
          !modified &&
          !composing &&
          onDisclose(selectedValue, event.key === "ArrowRight")
        ) {
          event.preventDefault();
          return;
        }
        if (event.key !== "Backspace" || search.length > 0 || !searchScope) {
          return;
        }
        event.preventDefault();
        clearSearchScope();
      }}
      startAdornment={
        hasScope ? (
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
    />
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

/** Pages by name while typing, so hub tabs the sidebar folds stay one search away. */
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

function SearchResults({
  error,
  families,
  hasResults,
  isDevtoolsVisible,
  isLoading,
  navigate,
  onClose,
  onSelectResult,
  results,
  retry,
  search,
  searchScope,
  scopeLabel,
}: {
  error: unknown;
  families: ExpandedFamilies;
  hasResults: boolean;
  isDevtoolsVisible: boolean;
  isLoading: boolean;
  navigate: CommandMenuNavigate;
  onClose: () => void;
  onSelectResult: (item: SearchDestination) => void;
  results: SearchResultGroup[] | undefined;
  retry: () => void;
  search: string;
  searchScope: SearchableEntity | null;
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

  const seeAll = () => {
    navigate({
      to: "/search",
      search: { q: search, type: searchScope ?? undefined },
    });
    onClose();
  };

  return (
    <div>
      <CommandGroup
        heading={scopeLabel ? `${scopeLabel} matches` : "Best matches"}
      >
        {results.map((group) => (
          <SearchGroupItem
            key={group.key}
            expanded={families.isExpanded(group.key)}
            group={group}
            isDevtoolsVisible={isDevtoolsVisible}
            onSeeAll={seeAll}
            onSelect={onSelectResult}
            onToggle={() => families.toggle(group.key)}
          />
        ))}
      </CommandGroup>
      <CommandGroup>
        <CommandItem
          onSelect={seeAll}
          className="justify-center text-muted-foreground"
        >
          <MagnifyingGlassIcon className="mr-2 size-4" />
          See all results for "{search}"
        </CommandItem>
      </CommandGroup>
    </div>
  );
}

/** The menu shows two placements and two matched records per family. */
const COMMAND_FAMILY_CHILD_LIMIT = 2;

const familyItemValue = (group: ProductSearchGroup) =>
  `product-${group.primary.id}`;

function SearchGroupItem({
  expanded,
  group,
  isDevtoolsVisible,
  onSeeAll,
  onSelect,
  onToggle,
}: {
  expanded: boolean;
  group: SearchResultGroup;
  isDevtoolsVisible: boolean;
  onSeeAll: () => void;
  onSelect: (item: SearchDestination) => void;
  onToggle: () => void;
}) {
  if (group.kind === "entity") {
    return (
      <SearchEntityResultItem
        group={group}
        isDevtoolsVisible={isDevtoolsVisible}
        onSelect={onSelect}
      />
    );
  }

  const matchText = getSearchMatchText(group.bestMatch);
  const hasChildren = productFamilyHasChildren(group);
  const { children, hiddenCount } = productFamilyChildren(
    group,
    COMMAND_FAMILY_CHILD_LIMIT,
  );
  const regionId = `command-search-${group.primary.id}`;

  return (
    <>
      <div className="flex items-stretch">
        <CommandItem
          value={familyItemValue(group)}
          onSelect={() => onSelect(group.primary)}
          aria-expanded={hasChildren ? expanded : undefined}
          aria-controls={hasChildren ? regionId : undefined}
          className="min-w-0 flex-1 flex-wrap items-center gap-2 sm:flex-nowrap"
        >
          <SearchResultMedia item={group.primary} />
          <div className="min-w-0 flex-1">
            <div className="truncate text-sm">{group.primary.title}</div>
            <div className="truncate text-xs text-muted-foreground">
              {[group.primary.facts.join(" · "), productFamilySummary(group)]
                .filter(Boolean)
                .join(" · ")}
            </div>
            {isDevtoolsVisible && matchText && (
              <div
                className="truncate text-2xs text-muted-foreground"
                title={group.bestMatch.matchReason}
              >
                {matchText}
              </div>
            )}
          </div>
          <SearchFacts item={group.primary} />
          <SearchShortcode item={group.primary} />
        </CommandItem>
        {hasChildren && (
          <ProductFamilyToggle
            group={group}
            expanded={expanded}
            regionId={regionId}
            onToggle={onToggle}
            className="order-first size-11 hover:bg-muted focus-visible:outline-offset-[-2px] sm:size-9"
          />
        )}
      </div>
      {expanded && hasChildren && (
        <ProductFamilyRegion id={regionId} group={group} className="border-y">
          {children.map((child) => (
            <CommandItem
              key={child.key}
              // Two open families can share a kit component's placement.
              value={`${familyItemValue(group)}:${child.key}`}
              onSelect={() => onSelect(child.destination)}
              className="min-h-11 gap-2 pl-8 sm:min-h-9"
            >
              <ProductFamilyChildContent child={child} />
            </CommandItem>
          ))}
          {hiddenCount > 0 && (
            <CommandItem
              value={`more-${group.primary.id}`}
              onSelect={onSeeAll}
              className="min-h-11 justify-center text-xs text-muted-foreground sm:min-h-9"
            >
              <MagnifyingGlassIcon className="mr-2 size-4" />
              See {hiddenCount} more in full search
            </CommandItem>
          )}
        </ProductFamilyRegion>
      )}
    </>
  );
}

function SearchEntityResultItem({
  group,
  isDevtoolsVisible,
  onSelect,
}: {
  group: Extract<SearchResultGroup, { kind: "entity" }>;
  isDevtoolsVisible: boolean;
  onSelect: (item: SearchDestination) => void;
}) {
  const item = group.primary;
  const matchText = getSearchMatchText(item);

  return (
    <CommandItem
      value={`${item.entityKind}-${item.id}`}
      onSelect={() => onSelect(item)}
      className="flex flex-wrap items-center gap-2 sm:flex-nowrap"
    >
      <SearchResultMedia item={item} />
      <div className="min-w-0 flex-1">
        <div className="truncate text-sm">{item.title}</div>
        {searchHitContext(item) && (
          <div className="truncate text-xs text-muted-foreground">
            {searchHitContext(item)}
          </div>
        )}
        {group.linkedProduct && (
          <div className="truncate text-2xs text-muted-foreground">
            Linked to {group.linkedProduct.title}
          </div>
        )}
        {isDevtoolsVisible && matchText && (
          <div
            className="truncate text-2xs text-muted-foreground"
            title={item.matchReason}
          >
            {matchText}
          </div>
        )}
      </div>
      <SearchFacts item={item} />
      <SearchShortcode item={item} />
    </CommandItem>
  );
}

const LENS_WORDS = ["machinery", "lens", "shortcodes", "perf", "developer"];

/**
 * The Machinery lens switch: with no search, or when the search starts one
 * of its words. ⌘⇧. toggles the same switch.
 */
function MachineryLensCommand({
  search,
  onDone,
}: {
  search: string;
  onDone: () => void;
}) {
  const { on, toggle } = useMachineryLens();
  const query = search.trim().toLowerCase();
  if (query && !LENS_WORDS.some((word) => word.startsWith(query))) return null;
  return (
    <CommandGroup heading="Developer">
      <CommandItem
        value="machinery lens"
        onSelect={() => {
          toggle();
          onDone();
        }}
      >
        <EyeIcon className="size-4" />
        <span>{on ? "Turn off Machinery lens" : "Turn on Machinery lens"}</span>
        <span className="ms-auto font-mono text-xs text-muted-foreground">
          ⌘⇧.
        </span>
      </CommandItem>
    </CommandGroup>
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
  navigate: CommandMenuNavigate;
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
      <div className="px-2 pt-2 pb-1 text-xs text-muted-foreground">
        Tip: paste a shortcode (PRD-, LOC-, RCP-…) to jump instantly.
      </div>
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
