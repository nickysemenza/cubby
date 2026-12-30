import * as Sentry from "@sentry/tanstackstart-react";
import { getRouteApi, Outlet, useRouterState } from "@tanstack/react-router";
import { createClientOnlyFn } from "@tanstack/react-start";
import * as React from "react";
import { toast } from "sonner";

import {
  loadCommandMenu,
  markCommandMenuOpen,
} from "~/domains/command-menu/ui/command-menu-loader";
import { AppFooter } from "~/domains/shell/ui/app-footer";
import { AuthenticatedAppShell } from "~/domains/shell/ui/authenticated-app-shell";
import { MainNav } from "~/domains/shell/ui/main-nav";
import { BottomNav } from "~/entity/navigation/bottom-nav";
import { RecordOverlayProvider } from "~/entity/preview/record-overlay-provider";
import { setMutationAttemptActorScope } from "~/integrations/tanstack-query/mutation-attempt";
import { evictShellBadgeQueries } from "~/integrations/tanstack-query/operation-cache";
import { Provider } from "~/integrations/tanstack-query/root-provider";
import { useDatabaseChanges } from "~/integrations/tanstack-query/use-database-changes";
import { authClient } from "~/lib/auth-client";
import { recoverFromStaleAsset } from "~/lib/deploy-recovery";
import { useAppearanceSync } from "~/lib/hooks/use-appearance";
import { useDebug } from "~/lib/hooks/use-debug";
import { useHydrated } from "~/lib/hooks/use-hydrated";
import { useAppViewportBounds } from "~/lib/hooks/use-virtual-keyboard";
import {
  isNativeWorkspacePage,
  NativeWorkspaceBridge,
  useHostedRecordsPage,
} from "~/lib/native-workspace";
import { PerfProfiler } from "~/lib/perf/perf-profiler";
import {
  notifyShellBadgeActorScope,
  setShellBadgeActorScope,
} from "~/lib/read-consistency";
import { seedClientSession, type SessionSeed } from "~/lib/session-seed";
import { useNavAuthed } from "~/lib/use-nav-authed";
import { ErrorDetailsDialogHost } from "~/ui/primitives/error-details-dialog";
import { Toaster } from "~/ui/primitives/sonner";
import { TooltipProvider } from "~/ui/primitives/tooltip";

const rootRoute = getRouteApi("__root__");

function parseSeededUserId(sessionSeed: SessionSeed | null): string | null {
  if (!sessionSeed) return null;
  try {
    const parsed: unknown = JSON.parse(sessionSeed);
    if (
      typeof parsed === "object" &&
      parsed !== null &&
      "user" in parsed &&
      typeof parsed.user === "object" &&
      parsed.user !== null &&
      "id" in parsed.user &&
      typeof parsed.user.id === "string"
    ) {
      return parsed.user.id;
    }
  } catch {
    // SILENT: malformed seed falls back to the live session hook below.
  }
  return null;
}

// Keep production devtools out of the initial client path. The `devtools`
// flag still controls whether this lazy chunk is requested and mounted.
const loadTanStackDevtools = createClientOnlyFn(
  () => import("~/integrations/tanstack-devtools"),
);
const TanStackDevtoolsMount = React.lazy(loadTanStackDevtools);

/**
 * Refuses input until the page itself is hydrated. This sits in the root route
 * rather than the document because the router puts a Suspense boundary between
 * the two: the document hydrates first, and a tap in that gap lands on server
 * markup React may still replace.
 */
export function RootComponent() {
  const hydrated = useHydrated();
  return (
    <div className="contents" inert={!hydrated}>
      <RootShell />
    </div>
  );
}

function RootShell() {
  useAppearanceSync();
  const nativeWorkspaceParam = rootRoute.useSearch({
    select: (search) => search.nativeWorkspace,
  });
  const pathname = useRouterState({
    select: (state) => state.location.pathname,
  });
  const nativeAuth =
    Boolean(nativeWorkspaceParam) && pathname.startsWith("/auth/");
  const nativeWorkspace =
    nativeAuth || isNativeWorkspacePage(pathname, nativeWorkspaceParam);
  const buildMetadata = rootRoute.useLoaderData();
  const { queryClient, sessionSeed } = rootRoute.useRouteContext();
  // Render precedes the session atom's mount, which issues the first read.
  seedClientSession(sessionSeed);
  const seededUserId = React.useMemo(
    () => parseSeededUserId(sessionSeed),
    [sessionSeed],
  );
  const mainContentId = React.useId();
  const authed = useNavAuthed();
  const session = authClient.useSession();
  const sessionUserId = session.data?.user?.id;
  const sessionUserEmail = session.data?.user?.email;
  const sessionUserName = session.data?.user?.name;
  const activeUserId = session.isPending
    ? seededUserId
    : (sessionUserId ?? null);
  const previousActorRef = React.useRef<string | null>(null);
  // Bind actor scope synchronously in the browser as soon as the seeded or live
  // user id is known, and clear it when the session resolves as signed out.
  if (typeof window !== "undefined") {
    setMutationAttemptActorScope(activeUserId);
    setShellBadgeActorScope(activeUserId, { notify: false });
  }
  React.useLayoutEffect(() => {
    const previousActor = previousActorRef.current;
    previousActorRef.current = activeUserId;
    if (previousActor !== activeUserId) {
      notifyShellBadgeActorScope();
      if (previousActor !== null) {
        evictShellBadgeQueries(queryClient);
      }
    }
  }, [queryClient, activeUserId]);
  React.useEffect(() => {
    if (session.isPending) return;
    setMutationAttemptActorScope(sessionUserId ?? null);
    setShellBadgeActorScope(sessionUserId ?? null);
    Sentry.setUser(
      sessionUserId
        ? {
            id: sessionUserId,
            email: sessionUserEmail,
            username: sessionUserName,
          }
        : null,
    );
  }, [session.isPending, sessionUserId, sessionUserEmail, sessionUserName]);
  const isWorkspaceRoute = useRouterState({
    select: (state) =>
      state.matches.some(
        (match) => match.routeId === "/_authenticated" || match.routeId === "/",
      ),
  });
  const workspace = authed && isWorkspaceRoute;
  const menu = React.useRef<CommandMenuHandle>(null);
  const openCommandMenu = React.useCallback(() => menu.current?.open(), []);

  const routeContent = (
    <PerfProfiler id="route">
      <Outlet />
    </PerfProfiler>
  );

  return (
    <TooltipProvider delay={400} closeDelay={100}>
      <Provider queryClient={queryClient}>
        <RecordOverlayProvider>
          <a
            href={`#${mainContentId}`}
            className="fixed start-2 top-0 z-[100] -translate-y-full border border-foreground bg-card px-4 py-2 text-sm font-medium text-foreground transition-transform focus:top-[calc(env(safe-area-inset-top)+0.5rem)] focus:translate-y-0 print:hidden"
          >
            Skip to main content
          </a>
          {nativeWorkspace ? (
            <main
              id={mainContentId}
              tabIndex={-1}
              data-native-workspace
              className={
                nativeWorkspaceParam === "records"
                  ? "min-h-dvh w-full min-w-0 bg-canvas pt-(--app-chrome-top) pr-[env(safe-area-inset-right)] pb-[calc(var(--app-chrome-bottom)+1rem)] pl-[env(safe-area-inset-left)] [--app-chrome-bottom:env(safe-area-inset-bottom)] [--app-chrome-top:env(safe-area-inset-top)] md:pb-(--app-chrome-bottom)"
                  : "w-full min-w-0 [--app-chrome-bottom:0px] [--app-chrome-top:0px]"
              }
            >
              <NativeWorkspaceBridge />
              {nativeWorkspaceParam === "records" && <HostedRecordsPage />}
              {!nativeAuth && routeContent}
            </main>
          ) : workspace ? (
            <AuthenticatedAppShell
              buildMetadata={buildMetadata}
              mainContentId={mainContentId}
              onSearchClick={openCommandMenu}
              navigationProgress={<NavigationProgress />}
            >
              {routeContent}
            </AuthenticatedAppShell>
          ) : (
            <div className="flex min-h-dvh flex-col">
              <div className="safe-top sticky top-0 z-40 border-b bg-card print:hidden">
                <div className="mx-auto flex h-12 w-full max-w-7xl items-center px-2 md:px-6">
                  <MainNav onSearchClick={openCommandMenu} />
                </div>
                <NavigationProgress />
              </div>
              <main
                id={mainContentId}
                tabIndex={-1}
                className="w-full flex-1 px-2 pt-4 pb-[calc(var(--app-chrome-bottom,4rem)+1rem)] md:px-6 md:pb-4"
              >
                {routeContent}
              </main>
              <AppFooter metadata={buildMetadata} />
            </div>
          )}
          {!nativeWorkspace && (
            <BottomNav authed={authed} workspace={workspace} />
          )}
          {!nativeWorkspace && <CommandMenuHost ref={menu} />}
          {/* Outside the shell, so it needs the tab bar's height said again. */}
          <div
            className={
              nativeWorkspace
                ? "contents"
                : "contents [--app-chrome-bottom:calc(3.5rem+1px+env(safe-area-inset-bottom))] md:[--app-chrome-bottom:0px]"
            }
          >
            <Toaster />
          </div>
          <ErrorDetailsDialogHost />
          <DevtoolsWrapper />
        </RecordOverlayProvider>
      </Provider>
    </TooltipProvider>
  );
}

/** The ordinary shell's sheet bounds above the keyboard and live household
 * changes, plus the page opens and reports native relies on. */
function HostedRecordsPage() {
  useAppViewportBounds();
  // Subscribing before the first read would answer it with a second one.
  return useHostedRecordsPage() ? <DatabaseChanges /> : null;
}

function DatabaseChanges() {
  useDatabaseChanges();
  return null;
}

type CommandMenuHandle = { open: () => void };
type CommandMenuComponent = Awaited<
  ReturnType<typeof loadCommandMenu>
>["default"];

export function CommandMenuHost({
  ref,
  load = loadCommandMenu,
}: {
  ref: React.Ref<CommandMenuHandle>;
  load?: typeof loadCommandMenu;
}) {
  const [commandMenuOpen, setCommandMenuOpen] = React.useState(false);
  // Only fetch and mount the command menu chunk once it's first requested.
  // A failed chunk load leaves `Menu` null so a later open retries cleanly.
  const [Menu, setMenu] = React.useState<CommandMenuComponent | null>(null);
  const loadingRef = React.useRef(false);
  const mountedRef = React.useRef(true);

  React.useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const ensureLoaded = React.useCallback(() => {
    if (Menu || loadingRef.current) return;
    loadingRef.current = true;
    void load().then(
      ({ default: Loaded }) => {
        loadingRef.current = false;
        if (mountedRef.current) setMenu(() => Loaded);
      },
      (error: unknown) => {
        loadingRef.current = false;
        if (!mountedRef.current) return;
        setCommandMenuOpen(false);
        const decision = recoverFromStaleAsset(error);
        if (decision !== "scheduled" && decision !== "pending") {
          Sentry.captureException(error);
          toast.error("Could not load command menu. Try opening it again.");
        }
      },
    );
  }, [Menu, load]);

  const openCommandMenu = React.useCallback(() => {
    markCommandMenuOpen();
    ensureLoaded();
    setCommandMenuOpen(true);
  }, [ensureLoaded]);

  // Shell-owned ⌘K (toggles) and `/` (opens when not typing in an input)
  // hotkeys so shortcuts work before the lazily loaded menu has mounted.
  React.useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "k" && (e.metaKey || e.ctrlKey)) {
        e.preventDefault();
        if (!commandMenuOpen) markCommandMenuOpen();
        ensureLoaded();
        setCommandMenuOpen((prev) => !prev);
        return;
      }
      if (
        e.key === "/" &&
        !e.metaKey &&
        !e.ctrlKey &&
        !e.altKey &&
        !commandMenuOpen
      ) {
        const target = e.target;
        const editable =
          target instanceof HTMLElement &&
          (target.isContentEditable ||
            target.tagName === "INPUT" ||
            target.tagName === "TEXTAREA" ||
            target.tagName === "SELECT" ||
            target.getAttribute("role") === "textbox");
        if (editable) return;
        e.preventDefault();
        openCommandMenu();
      }
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [commandMenuOpen, ensureLoaded, openCommandMenu]);

  React.useImperativeHandle(ref, () => ({ open: openCommandMenu }), [
    openCommandMenu,
  ]);
  return Menu ? (
    <Menu open={commandMenuOpen} onOpenChange={setCommandMenuOpen} />
  ) : null;
}

/** A quiet progress rule only for navigations slow enough for users to notice. */
function NavigationProgress() {
  const isLoading = useRouterState({ select: (state) => state.isLoading });
  const [visible, setVisible] = React.useState(false);

  React.useEffect(() => {
    if (!isLoading) {
      setVisible(false);
      return;
    }
    const timeout = window.setTimeout(() => setVisible(true), 120);
    return () => window.clearTimeout(timeout);
  }, [isLoading]);

  return (
    <div
      aria-hidden="true"
      className="absolute inset-x-0 bottom-0 h-0.5 overflow-hidden"
    >
      {visible && (
        <div className="h-full w-2/5 animate-[progress-travel_1.5s_linear_infinite] bg-primary motion-reduce:animate-none" />
      )}
    </div>
  );
}

function DevtoolsWrapper() {
  const { isDevtoolsVisible } = useDebug();

  if (!isDevtoolsVisible) {
    return null;
  }

  return (
    <React.Suspense fallback={null}>
      <TanStackDevtoolsMount />
    </React.Suspense>
  );
}
