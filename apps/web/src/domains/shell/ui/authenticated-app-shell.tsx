import { Link, useLocation, useRouter } from "@tanstack/react-router";
import { cn } from "cn";
import {
  type ReactNode,
  Suspense,
  useEffect,
  useMemo,
  useRef,
  useSyncExternalStore,
} from "react";
import { z } from "zod";

import { preloadCommandMenu } from "~/domains/command-menu/ui/command-menu-loader";
import { SidebarBuildPopover } from "~/domains/shell/ui/app-footer";
import { BrandLink, LOGO_SRC } from "~/domains/shell/ui/brand-link";
import {
  AuthenticatedShellAccount,
  MobileShellControls,
} from "~/entity/navigation/authenticated-shell-controls";
import { HubRow } from "~/entity/navigation/hub-row";
import { resolveMobileRoute } from "~/entity/navigation/mobile-route-descriptor";
import {
  navLeafForPath,
  settingsNavItem,
  useCurrentSidebarItem,
  useHubRowVisibility,
} from "~/entity/navigation/nav-items";
import { useNavigationCounts } from "~/entity/navigation/navigation-count-badge";
import { QuickActionsMenu } from "~/entity/navigation/quick-actions-menu";
import { SidebarNav, SidebarRailLeaf } from "~/entity/navigation/sidebar-nav";
import { ShellWorkStatus } from "~/entity/navigation/work-nav-status";
import { useDatabaseChanges } from "~/integrations/tanstack-query/use-database-changes";
import type { BuildMetadata } from "~/lib/build-metadata";
import { useHydrated } from "~/lib/hooks/use-hydrated";
import { useLocalStorage } from "~/lib/hooks/use-local-storage";
import {
  useAppViewportBounds,
  useVirtualKeyboard,
} from "~/lib/hooks/use-virtual-keyboard";
import { IconTile } from "~/ui/domain/icon-tile";
import { ChevronLeftIcon } from "~/ui/icons/chevron-left.gen";
import { ChevronRightIcon } from "~/ui/icons/chevron-right.gen";
import { SearchIcon } from "~/ui/icons/search.gen";
import { SidebarIcon } from "~/ui/icons/sidebar.gen";
import { BackgroundRefreshStatus } from "~/ui/primitives/background-refresh-status";
import { Button } from "~/ui/primitives/button";
import { Kbd } from "~/ui/primitives/kbd";
import { domainForRoute } from "~/ui/surfaces/domain-wayfinding";
import { createInAppHistory } from "~/ui/surfaces/in-app-history";

const collapsedPreferenceSchema = z.boolean();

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
 * beside a tray-toned sidebar that lists each root's main links under it. The
 * md rail is intentionally forced: a person's wide/compact preference applies
 * only when there is space for the full sidebar, and a tablet visit must
 * never overwrite that preference. ⌘\ (Ctrl+\) toggles the 48px icon rail
 * instantly.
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
  const hubRow = useHubRowVisibility();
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
      data-sidebar-labelled={expanded ? "" : undefined}
      data-hydrated={hydrated ? "true" : "false"}
      data-mobile-keyboard={keyboardOpen ? "open" : "closed"}
      className={cn(
        "min-h-dvh bg-canvas [--app-chrome-bottom:calc(3.5rem+1px+env(safe-area-inset-bottom))] [--app-chrome-top:calc(3rem+1px+env(safe-area-inset-top))] md:flex md:[--app-chrome-bottom:0rem] md:[--app-chrome-top:0rem]",
        keyboardOpen && "[--app-chrome-bottom:0rem]",
        // Viewport pages subtract the desktop hub row; phones hide it there.
        hubRow !== "never" && "md:[--app-hub-row:calc(2.25rem+1px)]",
        hubRow === "unlabelled" && expanded && "lg:[--app-hub-row:0rem]",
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
          <MobileRouteBar pathname={pathname} />
          {navigationProgress}
        </div>
        <div className="fixed inset-x-0 top-0 z-40 hidden h-0.5 md:block print:hidden">
          {navigationProgress}
        </div>
        {/* Phone clearance tracks the fixed bar and home-indicator inset. */}
        <main
          id={mainContentId}
          tabIndex={-1}
          className="min-w-0 flex-1 scroll-pt-(--app-chrome-top) pb-[calc(var(--app-chrome-bottom)+1rem)] md:scroll-pt-0 md:pb-0"
        >
          <HubRow />
          {children}
        </main>
      </div>
    </div>
  );
}

function MobileRouteBar({ pathname }: { pathname: string }) {
  const router = useRouter();
  const history = useMemo(() => createInAppHistory(router.history), [router]);
  const canGoBack = useSyncExternalStore(
    history.subscribe,
    history.getSnapshot,
    () => false,
  );
  const descriptor = resolveMobileRoute(pathname);
  const { parentTo } = descriptor;
  const leaf = navLeafForPath(pathname);
  const domain = leaf?.domain ?? domainForRoute(pathname);
  const RouteIcon = leaf?.icon;

  return (
    <div className="flex h-12 w-full items-center pr-1 pl-1">
      {pathname === "/" ? (
        <div className="min-w-0 flex-1 pl-1">
          <BrandLink />
        </div>
      ) : (
        <>
          {parentTo !== null && (
            <Button
              aria-label="Back"
              onClick={() => {
                if (canGoBack) router.history.back();
                else void router.navigate({ to: parentTo });
              }}
              variant="ghost"
              size="icon"
              className="size-11 shrink-0"
            >
              <ChevronLeftIcon className="size-5" />
            </Button>
          )}
          <div
            className={cn(
              "flex min-w-0 flex-1 items-center gap-2",
              descriptor.parentTo === null && "pl-2",
            )}
          >
            {domain && RouteIcon && descriptor.parentTo !== null ? (
              <IconTile
                size="xs"
                domain={domain}
                variant="solid"
                aria-hidden="true"
                className="size-6 rounded-inner-control [&>svg]:size-3.5"
              >
                <RouteIcon weight="bold" />
              </IconTile>
            ) : null}
            <p className="truncate font-heading text-sm font-semibold tracking-tight text-foreground-strong">
              {descriptor.label}
            </p>
          </div>
        </>
      )}
      <Suspense
        fallback={<div className="h-11 w-33 shrink-0" aria-hidden="true" />}
      >
        <MobileShellControls />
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
  const current = useCurrentSidebarItem();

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
            "flex min-w-0 items-center gap-1",
            expanded && "lg:pl-1",
          )}
        >
          <img src={LOGO_SRC} alt="" className="size-5 shrink-0" />
          {expanded && (
            <span className="hidden truncate font-heading text-base font-semibold tracking-[-0.02em] text-foreground-strong lg:block">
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
          "flex shrink-0 flex-col items-center gap-0.5 px-1 pt-1 pb-2",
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
            "size-7 gap-1 rounded-control border-border bg-card p-0 text-muted-foreground",
            expanded &&
              "lg:h-7 lg:w-auto lg:flex-1 lg:justify-start lg:px-1 lg:text-sm",
          )}
          aria-label="Search"
          aria-keyshortcuts="Meta+K Control+K"
          title="Search Cubby (⌘K)"
        >
          <SearchIcon className="size-3.5" />
          {expanded && (
            <span className="hidden lg:contents">
              Search
              <Kbd className="ml-auto bg-well px-0.5 font-mono text-2xs">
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
        className="relative min-h-0 flex-1 [scrollbar-width:thin] overflow-y-auto overscroll-contain px-1"
        aria-label="Cubby"
      >
        <div className={cn(expanded && "lg:hidden")}>
          <SidebarNav expanded={false} current={current} countFor={countFor} />
        </div>
        {expanded && (
          <div className="hidden lg:block">
            <SidebarNav expanded current={current} countFor={countFor} />
          </div>
        )}
      </nav>
      {/* Background work is pinned under the scrolling links as one quiet
          line, so it is never scrolled out of view; idle, it is absent. */}
      <div className="shrink-0 px-1">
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
          "mx-1 flex shrink-0 flex-col items-center gap-0.5 border-t border-border py-1",
          expanded && "lg:min-h-9 lg:flex-row lg:justify-between",
        )}
      >
        <Suspense fallback={<div className="size-7" aria-hidden="true" />}>
          <div className="[&_[data-slot=dropdown-menu-trigger]]:border-transparent [&_[data-slot=dropdown-menu-trigger]]:bg-transparent [&_[data-slot=dropdown-menu-trigger]]:hover:bg-sidebar-accent">
            <AuthenticatedShellAccount />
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
        <SidebarRailLeaf
          item={settingsNavItem}
          active={current === settingsNavItem}
        />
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
