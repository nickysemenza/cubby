import { Link, useLocation, useRouter } from "@tanstack/react-router";
import { cn } from "cn";
import {
  type ReactNode,
  memo,
  Suspense,
  useEffect,
  useId,
  useMemo,
  useRef,
  useSyncExternalStore,
} from "react";
import { z } from "zod";

import { preloadCommandMenu } from "~/domains/command-menu/ui/command-menu-loader";
import { SidebarBuildPopover } from "~/domains/shell/ui/app-footer";
import { MainNav } from "~/domains/shell/ui/main-nav";
import {
  AuthenticatedShellAccount,
  AuthenticatedShellControls,
} from "~/entity/navigation/authenticated-shell-controls";
import { HubRow } from "~/entity/navigation/hub-row";
import { hubTabForPath } from "~/entity/navigation/hubs";
import { resolveMobileRoute } from "~/entity/navigation/mobile-route-descriptor";
import {
  completeNavLeaves,
  findActiveTo,
  navIconClass,
  navCurrentClass,
  topNavItems,
  type NavGroup,
  type NavItem,
  navItemLinkProps,
  navGroups,
  settingsNavItem,
  useActiveTo,
} from "~/entity/navigation/nav-items";
import {
  NavigationBadgeLink,
  useNavigationCounts,
  type NavigationCount,
  type NavigationCountFor,
} from "~/entity/navigation/navigation-count-badge";
import { QuickActionsMenu } from "~/entity/navigation/quick-actions-menu";
import {
  SidebarRailGroup as RailGroupFlyout,
  SidebarRailLeaf as RailLeaf,
} from "~/entity/navigation/sidebar-rail-group";
import { ShellWorkStatus } from "~/entity/navigation/work-nav-status";
import { useDatabaseChanges } from "~/integrations/tanstack-query/use-database-changes";
import type { BuildMetadata } from "~/lib/build-metadata";
import { useHydrated } from "~/lib/hooks/use-hydrated";
import { useLocalStorage } from "~/lib/hooks/use-local-storage";
import {
  useAppViewportBounds,
  useVirtualKeyboard,
} from "~/lib/hooks/use-virtual-keyboard";
import { DomainDot, IconTile } from "~/ui/domain/icon-tile";
import { ChevronDownIcon } from "~/ui/icons/chevron-down.gen";
import { ChevronLeftIcon } from "~/ui/icons/chevron-left.gen";
import { ChevronRightIcon } from "~/ui/icons/chevron-right.gen";
import { SearchIcon } from "~/ui/icons/search.gen";
import { SidebarIcon } from "~/ui/icons/sidebar.gen";
import { BackgroundRefreshStatus } from "~/ui/primitives/background-refresh-status";
import { Button } from "~/ui/primitives/button";
import { Kbd } from "~/ui/primitives/kbd";
import { domainForRoute } from "~/ui/surfaces/domain-wayfinding";
import { createInAppHistory } from "~/ui/surfaces/in-app-history";

const LOGO_SRC = import.meta.env.DEV ? "/favicon-dev.svg" : "/favicon.svg";
const collapsedPreferenceSchema = z.boolean();
const foldedGroupsSchema = z.record(z.string(), z.boolean());
const defaultFoldOverrides = {};
const ShellControls = AuthenticatedShellControls;
const ShellAccount = AuthenticatedShellAccount;

type AuthenticatedAppShellProps = {
  children: ReactNode;
  buildMetadata: BuildMetadata;
  mainContentId: string;
  navigationProgress: ReactNode;
  onSearchClick: () => void;
};

/** ⌘\ on Apple platforms, Ctrl+\ elsewhere: collapse or expand the sidebar. */
function isSidebarShortcut(event: KeyboardEvent) {
  return (
    event.key === "\\" &&
    (event.metaKey || event.ctrlKey) &&
    !event.altKey &&
    !event.shiftKey
  );
}

/**
 * The authenticated workspace frame, on the Sunroom ladder: the canvas page
 * beside a tray-toned sidebar that keeps the whole sidebar tree in view at
 * once. The md rail is intentionally forced: a person's wide/compact
 * preference applies only when there is space for the full 168px sidebar, and
 * a tablet visit must never overwrite that preference. ⌘\ (Ctrl+\) toggles
 * the 48px icon rail instantly.
 */
export function AuthenticatedAppShell({
  children,
  buildMetadata,
  mainContentId,
  navigationProgress,
  onSearchClick,
}: AuthenticatedAppShellProps) {
  useAppViewportBounds();
  const [collapsed, setCollapsed] = useLocalStorage(
    "app-shell:sidebar-collapsed",
    collapsedPreferenceSchema,
    false,
  );
  const expanded = !collapsed;
  const pathname = useLocation({ select: (location) => location.pathname });
  const onHubTab = hubTabForPath(pathname) !== undefined;
  const keyboardOpen = useVirtualKeyboard();
  const hydrated = useHydrated();
  useDatabaseChanges();
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (!isSidebarShortcut(event)) return;
      event.preventDefault();
      setCollapsed((value) => !value);
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [setCollapsed]);

  return (
    <div
      data-app-shell="authenticated"
      data-hydrated={hydrated ? "true" : "false"}
      data-mobile-keyboard={keyboardOpen ? "open" : "closed"}
      className={cn(
        "min-h-dvh bg-canvas [--app-chrome-bottom:calc(3.5rem+1px+env(safe-area-inset-bottom))] [--app-chrome-top:calc(3rem+1px+env(safe-area-inset-top))] md:flex md:[--app-chrome-bottom:0rem] md:[--app-chrome-top:0rem]",
        keyboardOpen && "[--app-chrome-bottom:0rem]",
        // Viewport pages subtract the desktop hub row; phones hide it there.
        onHubTab && "md:[--app-hub-row:calc(2.25rem+1px)]",
      )}
    >
      <WorkspaceSidebar
        buildMetadata={buildMetadata}
        expanded={expanded}
        onToggle={() => setCollapsed((value) => !value)}
        onSearchClick={onSearchClick}
      />
      <div className="flex min-h-dvh min-w-0 flex-1 flex-col">
        {/* Today owns the Cubby mark. Working routes use semantic local chrome
            so a deep link still says where it is and where Back will go. */}
        <div className="safe-top sticky top-0 z-40 overflow-x-clip border-b border-border bg-sidebar md:hidden print:hidden">
          <MobileRouteBar pathname={pathname} onSearchClick={onSearchClick} />
          {navigationProgress}
        </div>
        <div className="fixed inset-x-0 top-0 z-40 hidden h-0.5 md:block print:hidden">
          {navigationProgress}
        </div>
        {/* Phone clearance tracks the fixed bar and home-indicator inset. */}
        <main
          id={mainContentId}
          tabIndex={-1}
          className="min-w-0 flex-1 pb-[calc(var(--app-chrome-bottom)+1rem)] md:pb-0"
        >
          <HubRow />
          {children}
        </main>
      </div>
    </div>
  );
}

function MobileRouteBar({
  pathname,
  onSearchClick,
}: {
  pathname: string;
  onSearchClick: () => void;
}) {
  const router = useRouter();
  const history = useMemo(() => createInAppHistory(router.history), [router]);
  const canGoBack = useSyncExternalStore(
    history.subscribe,
    history.getSnapshot,
    () => false,
  );
  const descriptor = resolveMobileRoute(pathname);
  if (descriptor.tab === "today") {
    return (
      <div className="flex h-12 w-full items-center px-2">
        <MainNav onSearchClick={onSearchClick} />
      </div>
    );
  }
  const activeTo = findActiveTo(pathname);
  const activeItem = completeNavLeaves.find((item) => item.to === activeTo);
  const domain = activeItem?.domain ?? domainForRoute(pathname);
  const RouteIcon =
    activeItem?.icon ??
    (domain
      ? navGroups.find((group) => group.domain === domain)?.icon
      : undefined);

  return (
    <div className="grid h-12 w-full grid-cols-[2.75rem_minmax(0,1fr)_auto] items-center pr-2 pl-1">
      <Button
        aria-label="Back"
        onClick={() => {
          if (canGoBack) router.history.back();
          else void router.navigate({ to: descriptor.parentTo ?? "/" });
        }}
        variant="ghost"
        size="icon"
        className="size-11"
      >
        <ChevronLeftIcon className="size-5" />
      </Button>
      <div className="flex min-w-0 items-center gap-2">
        {domain && RouteIcon ? (
          <IconTile
            size="xs"
            domain={domain}
            variant="solid"
            aria-hidden="true"
            className="size-6 rounded-[6px] [&>svg]:size-3.5"
          >
            <RouteIcon weight="bold" />
          </IconTile>
        ) : null}
        <p className="truncate font-heading text-sm font-semibold tracking-tight text-foreground-strong">
          {descriptor.label}
        </p>
      </div>
      <Suspense fallback={<div className="h-8 w-20" aria-hidden="true" />}>
        <ShellControls />
      </Suspense>
    </div>
  );
}

function WorkspaceSidebar({
  buildMetadata,
  expanded,
  onToggle,
  onSearchClick,
}: {
  buildMetadata: BuildMetadata;
  expanded: boolean;
  onToggle: () => void;
  onSearchClick: () => void;
}) {
  const accountRowRef = useRef<HTMLDivElement>(null);
  const countFor = useNavigationCounts();
  const activeTo = useActiveTo();
  const [foldedGroups, setFoldedGroups] = useLocalStorage(
    "app-shell:sidebar-fold-overrides",
    foldedGroupsSchema,
    defaultFoldOverrides,
  );

  return (
    <aside
      className={cn(
        "sticky top-0 hidden h-dvh shrink-0 border-r border-border bg-sidebar md:flex md:w-[var(--app-sidebar-collapsed-width)] md:flex-col print:hidden",
        expanded
          ? "lg:w-[var(--app-sidebar-expanded-width)]"
          : "lg:w-[var(--app-sidebar-collapsed-width)]",
      )}
      aria-label="Workspace navigation"
      data-app-rail
      data-sidebar-state={expanded ? "expanded" : "collapsed"}
    >
      <div
        className={cn(
          "flex h-(--app-sidebar-header-height) shrink-0 items-center justify-center border-b border-border bg-sidebar px-2",
          expanded && "lg:justify-between",
        )}
      >
        <Link
          to="/"
          aria-label="Cubby home"
          className={cn(
            "flex min-w-0 items-center gap-1.5",
            expanded && "lg:pl-1",
          )}
        >
          <img src={LOGO_SRC} alt="" className="size-[21px] shrink-0" />
          {expanded && (
            <span className="hidden truncate font-heading text-base font-[650] tracking-[-0.025em] text-foreground-strong lg:block">
              Cubby
            </span>
          )}
        </Link>
        {expanded && (
          <SidebarToggle
            expanded
            onToggle={onToggle}
            className="hidden lg:flex"
          />
        )}
      </div>
      <div
        className={cn(
          "flex shrink-0 flex-col items-center gap-[3px] px-[7px] pt-1.5 pb-2",
          expanded && "lg:flex-row lg:items-stretch",
        )}
      >
        <Button
          variant="outline"
          size="sm"
          onClick={onSearchClick}
          onPointerEnter={preloadCommandMenu}
          onFocus={preloadCommandMenu}
          onTouchStart={preloadCommandMenu}
          className={cn(
            "size-7 gap-[5px] rounded-[7px] border-border bg-card p-0 text-muted-foreground",
            expanded &&
              "lg:h-7 lg:w-auto lg:flex-1 lg:justify-start lg:px-1.5 lg:text-[13px]",
          )}
          aria-label="Search"
          aria-keyshortcuts="Meta+K Control+K"
          title="Search Cubby (⌘K)"
        >
          <SearchIcon className="size-3.5" />
          {expanded && (
            <span className="hidden lg:contents">
              Search
              <Kbd className="ml-auto bg-well px-0.5 font-mono text-[11px]">
                ⌘K
              </Kbd>
            </span>
          )}
        </Button>
        <Suspense fallback={<div className="size-7" aria-hidden="true" />}>
          <QuickActionsMenu expanded={false} />
        </Suspense>
      </div>
      <nav
        // `relative`: the nav's sr-only counts are absolutely positioned; without
        // a positioned scroller they escape its clip and stretch the document
        // past the shell, so scrolling a button into view drags the shell up.
        className="relative min-h-0 flex-1 [scrollbar-width:none] overflow-y-auto overscroll-contain px-[7px]"
        aria-label="Cubby"
      >
        {topNavItems.map((item) => (
          <SidebarTopLeaf
            {...countFor(item)}
            key={item.to}
            item={item}
            active={activeTo === item.to}
            expanded={expanded}
          />
        ))}
        {navGroups.map((group) => (
          <SidebarGroup
            countFor={countFor}
            key={group.id}
            group={group}
            expanded={expanded}
            activeTo={activeTo}
            folded={foldedGroups[group.id] ?? group.defaultFolded}
            onToggleFolded={() =>
              setFoldedGroups((overrides) => ({
                ...overrides,
                [group.id]: !(overrides[group.id] ?? group.defaultFolded),
              }))
            }
          />
        ))}
      </nav>
      {/* Background work is pinned under the scrolling tree as one quiet
          line, so it is never scrolled out of view; idle, it is absent. */}
      <div className="shrink-0 px-[7px]">
        <div className={cn("flex", expanded && "lg:hidden")}>
          <ShellWorkStatus variant="rail" />
        </div>
        {expanded && (
          <div className="hidden lg:block">
            <ShellWorkStatus variant="line" />
          </div>
        )}
      </div>
      <div
        ref={accountRowRef}
        className={cn(
          "mx-[7px] flex shrink-0 flex-col items-center gap-px border-t border-border pt-[3px] pb-1",
          expanded && "lg:min-h-9 lg:flex-row lg:justify-between",
        )}
      >
        <Suspense fallback={<div className="size-7" aria-hidden="true" />}>
          <div className="[&_[data-slot=dropdown-menu-trigger]]:border-transparent [&_[data-slot=dropdown-menu-trigger]]:bg-transparent [&_[data-slot=dropdown-menu-trigger]]:hover:bg-sidebar-accent">
            <ShellAccount />
          </div>
        </Suspense>
        <div className="empty:hidden">
          <BackgroundRefreshStatus />
        </div>
        <SidebarBuildPopover
          metadata={buildMetadata}
          expanded={expanded}
          anchor={accountRowRef}
        />
        <Suspense fallback={<SidebarRailLeafFallback item={settingsNavItem} />}>
          <RailLeaf
            item={settingsNavItem}
            active={activeTo === settingsNavItem.to}
          />
        </Suspense>
        {!expanded && (
          <SidebarToggle
            expanded={false}
            onToggle={onToggle}
            className="hidden lg:flex"
          />
        )}
      </div>
    </aside>
  );
}

function SidebarToggle({
  expanded,
  onToggle,
  className,
}: {
  expanded: boolean;
  onToggle: () => void;
  className?: string;
}) {
  const label = expanded ? "Collapse sidebar" : "Expand sidebar";
  return (
    <Button
      type="button"
      variant="ghost"
      size="icon"
      onClick={onToggle}
      className={cn("size-7 text-muted-foreground", className)}
      aria-label={label}
      aria-keyshortcuts="Meta+Backslash Control+Backslash"
      title={`${label} (⌘\\)`}
    >
      {expanded ? (
        <SidebarIcon className="size-3.5" />
      ) : (
        <ChevronRightIcon className="size-3.5" />
      )}
    </Button>
  );
}

function SidebarTopLeaf({
  count,
  stale,
  item,
  active,
  expanded,
}: NavigationCount & {
  item: NavItem;
  active: boolean;
  expanded: boolean;
}) {
  return (
    <>
      <div className={cn("md:block", expanded && "lg:hidden")}>
        <Suspense fallback={<SidebarRailLeafFallback item={item} />}>
          <RailLeaf item={item} active={active} />
        </Suspense>
      </div>
      {expanded && (
        <div className="hidden lg:block">
          <SidebarFullLeaf
            count={count}
            stale={stale}
            item={item}
            active={active}
          />
        </div>
      )}
    </>
  );
}

function SidebarGroup({
  countFor,
  group,
  expanded,
  activeTo,
  folded,
  onToggleFolded,
}: {
  countFor: NavigationCountFor;
  group: NavGroup;
  expanded: boolean;
  activeTo: string | undefined;
  folded: boolean;
  onToggleFolded: () => void;
}) {
  return (
    <>
      <div className={cn("md:block", expanded && "lg:hidden")}>
        <Suspense fallback={<SidebarRailGroupFallback group={group} />}>
          <RailGroupFlyout
            countFor={countFor}
            group={group}
            activeTo={activeTo}
          />
        </Suspense>
      </div>
      {expanded && (
        <div className="hidden lg:block">
          <SidebarExpandedDomainGroup
            countFor={countFor}
            group={group}
            activeTo={activeTo}
            folded={folded}
            onToggleFolded={onToggleFolded}
          />
        </div>
      )}
    </>
  );
}

/**
 * The expanded rail is a direct route index whose sections fold; collapsed
 * mode keeps the flyout.
 */
function SidebarExpandedDomainGroup({
  countFor,
  group,
  activeTo,
  folded,
  onToggleFolded,
}: {
  countFor: NavigationCountFor;
  group: NavGroup;
  activeTo: string | undefined;
  folded: boolean;
  onToggleFolded: () => void;
}) {
  const routesId = useId();

  return (
    <section className="mt-[11px]" aria-label={group.label}>
      <button
        type="button"
        onClick={onToggleFolded}
        aria-expanded={!folded}
        aria-controls={routesId}
        className="group/fold flex h-[23px] w-full items-center gap-[7px] rounded-well px-1.5 text-[11px] font-semibold tracking-[0.85px] text-muted-foreground uppercase hover:text-foreground"
      >
        {group.domain ? (
          <DomainDot domain={group.domain} className="size-[7px]" />
        ) : (
          <span aria-hidden="true" className="size-1.5 shrink-0" />
        )}
        <span className="min-w-0 truncate">{group.label}</span>
        <ChevronDownIcon
          className={cn(
            // Visible at rest so foldability is discoverable; full on hover.
            "ml-auto size-3 opacity-70 transition-opacity group-hover/fold:opacity-100 group-focus-visible/fold:opacity-100",
            folded && "-rotate-90",
          )}
          aria-hidden="true"
        />
      </button>
      {/* A folded section still shows its current route, so the rail never
          loses the you-are-here cue. */}
      <div id={routesId}>
        {group.children
          .filter((item) => !folded || item.to === activeTo)
          .map((item) => (
            <SidebarFullLeaf
              {...countFor(item)}
              key={item.to}
              item={item}
              active={activeTo === item.to}
            />
          ))}
      </div>
    </section>
  );
}

function SidebarRailGroupFallback({ group }: { group: NavGroup }) {
  const Icon = group.icon;
  return (
    <button
      type="button"
      className="mb-0.5 flex size-7 items-center justify-center text-muted-foreground"
      aria-label={group.label}
      title={group.label}
      disabled
    >
      <Icon className={cn("size-3.5", navIconClass(group))} />
    </button>
  );
}

const SidebarFullLeaf = memo(function SidebarFullLeaf({
  item,
  active,
  count,
  stale,
}: NavigationCount & { item: NavItem; active: boolean }) {
  const Icon = item.icon;
  return (
    <NavigationBadgeLink
      count={count}
      stale={stale}
      item={item}
      render={(badge) => (
        <Link
          {...navItemLinkProps(item, active)}
          className={cn(
            "flex h-7 min-w-0 items-center gap-[7px] rounded-well px-1.5 text-[13px]",
            active
              ? navCurrentClass
              : "text-foreground-secondary hover:bg-sidebar-accent hover:text-foreground-strong",
          )}
        >
          {item.domain ? (
            <IconTile
              size="xs"
              domain={item.domain}
              variant="solid"
              className="size-[18px] rounded-[5px] [&>svg]:size-[13px]"
            >
              <Icon weight="bold" />
            </IconTile>
          ) : (
            <Icon
              className={cn("size-3.5 shrink-0", !active && navIconClass(item))}
              weight={active ? "bold" : "regular"}
            />
          )}
          <span className="min-w-0 truncate">{item.label}</span>
          {badge}
        </Link>
      )}
    />
  );
});

function SidebarRailLeafFallback({ item }: { item: NavItem }) {
  const Icon = item.icon;
  return (
    <button
      type="button"
      className="mb-0.5 flex size-7 items-center justify-center text-muted-foreground"
      aria-label={item.label}
      title={item.label}
      disabled
    >
      <Icon className="size-3.5" />
    </button>
  );
}
