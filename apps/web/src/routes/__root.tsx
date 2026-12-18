import * as Sentry from "@sentry/tanstackstart-react";
import type { QueryClient } from "@tanstack/react-query";
import {
  createRootRouteWithContext,
  HeadContent,
  Outlet,
  retainSearchParams,
  redirect,
  Scripts,
  useRouterState,
} from "@tanstack/react-router";
import { createClientOnlyFn } from "@tanstack/react-start";
import * as React from "react";
import { z } from "zod";

import {
  loadCommandMenu,
  markCommandMenuOpen,
  preloadCommandMenu,
} from "~/domains/command-menu/ui/command-menu-loader";
import { AppFooter } from "~/domains/shell/ui/app-footer";
import { AuthenticatedAppShell } from "~/domains/shell/ui/authenticated-app-shell";
import { MainNav } from "~/domains/shell/ui/main-nav";
import { BottomNav } from "~/entity/navigation/bottom-nav";
import { authClient } from "~/lib/auth-client";
import { getClientAuthed, getGuardSession } from "~/lib/auth-guard";
import {
  buildMetadataQueryOptions,
  SENTRY_RELEASE_META,
} from "~/lib/build-metadata";
import {
  appearanceScript,
  useAppearanceSync,
} from "~/lib/hooks/use-appearance";
import { useDebug } from "~/lib/hooks/use-debug";
import { useHydrated } from "~/lib/hooks/use-hydrated";
import {
  isNativeRunEvidence,
  isNativeConnections,
  isNativeWork,
  NativeWorkspaceBridge,
} from "~/lib/native-workspace";
import { PerfProfiler } from "~/lib/perf/perf-profiler";
import { seedClientSession } from "~/lib/session-seed";
import { useNavAuthed } from "~/lib/use-nav-authed";
import { IconProvider } from "~/ui/icon";
import { ErrorDetailsDialogHost } from "~/ui/primitives/error-details-dialog";
import { RouteErrorComponent } from "~/ui/primitives/route-error";
import { RouteNotFound } from "~/ui/primitives/route-not-found";
import { Toaster } from "~/ui/primitives/sonner";
import { TooltipProvider } from "~/ui/primitives/tooltip";

import { Provider } from "../integrations/tanstack-query/root-provider";

import appCss from "../styles.css?url";

// Lazy: the command menu pulls in cmdk + react-markdown + the agent stream,
// none of which is needed for first paint. Loaded on first ⌘K / search click.
const GlobalCommandMenu = React.lazy(loadCommandMenu);
// Keep production devtools out of the initial client path. The `devtools`
// flag still controls whether this lazy chunk is requested and mounted.
const loadTanStackDevtools = createClientOnlyFn(
  () => import("~/integrations/tanstack-devtools"),
);
const TanStackDevtoolsMount = React.lazy(loadTanStackDevtools);

interface MyRouterContext {
  queryClient: QueryClient;
}

const workspaceSearch = z.object({
  nativeWorkspace: z
    .enum(["run-evidence", "connections", "work"])
    .optional()
    .catch(undefined),
});

export const Route = createRootRouteWithContext<MyRouterContext>()({
  validateSearch: workspaceSearch,
  search: { middlewares: [retainSearchParams(["nativeWorkspace"])] },
  // Resolve `isAuthed` for nav chrome (MainNav, BottomNav) + the child guards
  // (`/`, `_authenticated`). On the SERVER (SSR / direct + refresh loads) read
  // the signed session cookie in-process so the first paint isn't a flash and
  // direct loads to protected routes gate server-side (the security path). On
  // CLIENT navigations read better-auth's in-memory session store synchronously
  // instead — `import.meta.env.SSR` is statically replaced, so the server-fn is
  // dead-code-eliminated from the client bundle and an in-app navigation no
  // longer pays a `/_serverFn/` round-trip.
  beforeLoad: async ({ location, search }) => {
    if (
      search.nativeWorkspace &&
      !isNativeRunEvidence(location.pathname, search.nativeWorkspace) &&
      !isNativeConnections(location.pathname, search.nativeWorkspace) &&
      !isNativeWork(location.pathname, search.nativeWorkspace) &&
      !location.pathname.startsWith("/auth/")
    ) {
      const params = new URLSearchParams(location.searchStr);
      params.delete("nativeWorkspace");
      const query = params.toString();
      const hash = location.hash.replace(/^#/u, "");
      // oxlint-disable-next-line typescript/only-throw-error -- TanStack Router redirect/notFound control flow
      throw redirect({
        href: `${location.pathname}${query ? `?${query}` : ""}${hash ? `#${hash}` : ""}`,
        replace: true,
        // Client materialization would retain the flag from the pending location.
        reloadDocument: true,
      });
    }
    if (import.meta.env.SSR) {
      const session = await getGuardSession();
      return { isAuthed: !!session, sessionSeed: session?.seed ?? null };
    }
    return { isAuthed: getClientAuthed(), sessionSeed: null };
  },
  loader: ({ context }) =>
    context.queryClient.ensureQueryData(buildMetadataQueryOptions),
  head: ({ loaderData }) => ({
    meta: [
      {
        // oxlint-disable-next-line unicorn/text-encoding-identifier-case -- HTML requires the literal `utf-8` charset label
        charSet: "utf-8",
      },
      // Browser Sentry reads the deployed release before hydration (router.tsx).
      ...(loaderData
        ? [{ name: SENTRY_RELEASE_META, content: loaderData.sentryRelease }]
        : []),
      {
        // Phone layouts are authored at 1×, so prevent accidental zoom-out
        // without blocking pinch-to-enlarge accessibility. Deliberately omit
        // maximum-scale / user-scalable=no: people must still be able to zoom
        // in when they need to read or operate dense household records.
        name: "viewport",
        content:
          "width=device-width, initial-scale=1, minimum-scale=1, viewport-fit=cover",
      },
      {
        title: "Cubby",
      },
      {
        name: "description",
        content:
          "A private household workspace for inventory, purchases, projects, recipes, and meal planning.",
      },
    ],
    links: [
      {
        rel: "stylesheet",
        href: appCss,
      },
      {
        rel: "icon",
        type: "image/svg+xml",
        // Localhost gets a hot-magenta variant so the dev tab is obvious
        // among prod tabs; build-time DEV flag → no hydration mismatch.
        href: import.meta.env.DEV ? "/favicon-dev.svg" : "/favicon.svg",
      },
    ],
  }),

  component: RootComponent,
  shellComponent: RootDocument,
  notFoundComponent: RouteNotFound,
  errorComponent: RouteErrorComponent,
});

function RootComponent() {
  useAppearanceSync();
  const nativeWorkspaceParam = Route.useSearch({
    select: (search) => search.nativeWorkspace,
  });
  const pathname = useRouterState({
    select: (state) => state.location.pathname,
  });
  const nativeAuth =
    Boolean(nativeWorkspaceParam) && pathname.startsWith("/auth/");
  const nativeWorkspace =
    nativeAuth ||
    isNativeRunEvidence(pathname, nativeWorkspaceParam) ||
    isNativeConnections(pathname, nativeWorkspaceParam) ||
    isNativeWork(pathname, nativeWorkspaceParam);
  const buildMetadata = Route.useLoaderData();
  const footer = <AppFooter metadata={buildMetadata} />;
  const { queryClient, sessionSeed } = Route.useRouteContext();
  // Render precedes the session atom's mount, which issues the first read.
  seedClientSession(sessionSeed);
  const mainContentId = React.useId();
  const authed = useNavAuthed();
  const session = authClient.useSession();
  const sessionUserId = session.data?.user?.id;
  const sessionUserEmail = session.data?.user?.email;
  const sessionUserName = session.data?.user?.name;
  React.useEffect(() => {
    if (session.isPending) return;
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
  const menu = React.useRef<CommandMenuHandle>(null);
  const openCommandMenu = React.useCallback(() => menu.current?.open(), []);

  const routeContent = (
    <PerfProfiler id="route">
      <Outlet />
    </PerfProfiler>
  );

  return (
    <IconProvider>
      <TooltipProvider delay={400} closeDelay={100}>
        <Provider queryClient={queryClient}>
          <a
            href={`#${mainContentId}`}
            className="fixed start-2 top-0 z-[100] -translate-y-full border border-foreground bg-card px-4 py-2 text-sm font-medium text-foreground transition-transform focus:top-[calc(env(safe-area-inset-top)+0.5rem)] focus:translate-y-0"
          >
            Skip to main content
          </a>
          {nativeWorkspace ? (
            <main
              id={mainContentId}
              tabIndex={-1}
              data-native-workspace
              className="w-full min-w-0 [--app-chrome-bottom:0px] [--app-chrome-top:0px]"
            >
              <NativeWorkspaceBridge />
              {!nativeAuth && routeContent}
            </main>
          ) : authed && isWorkspaceRoute ? (
            <AuthenticatedAppShell
              footer={footer}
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
                  <MainNav className="mx-0" onSearchClick={openCommandMenu} />
                </div>
                <NavigationProgress />
              </div>
              <main
                id={mainContentId}
                tabIndex={-1}
                className="w-full flex-1 px-2 pt-4 pb-20 md:px-6 md:pb-4"
              >
                {routeContent}
              </main>
              {footer}
            </div>
          )}
          {!nativeWorkspace && <BottomNav />}
          {!nativeWorkspace && <CommandMenuHost ref={menu} />}
          <Toaster />
          <ErrorDetailsDialogHost />
          <DevtoolsWrapper />
        </Provider>
      </TooltipProvider>
    </IconProvider>
  );
}

type CommandMenuHandle = { open: () => void };

function CommandMenuHost({ ref }: { ref: React.Ref<CommandMenuHandle> }) {
  const [commandMenuOpen, setCommandMenuOpen] = React.useState(false);
  // Only mount (and thus fetch the chunk for) the command menu once it's first
  // requested. `mounted` latches true so it stays mounted after the first open.
  const [commandMenuMounted, setCommandMenuMounted] = React.useState(false);

  const openCommandMenu = React.useCallback(() => {
    markCommandMenuOpen();
    preloadCommandMenu();
    setCommandMenuMounted(true);
    setCommandMenuOpen(true);
  }, []);

  // Shell-owned ⌘K (toggles) and `/` (opens when not typing in an input)
  // hotkeys so shortcuts work before the lazily loaded menu has mounted.
  React.useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "k" && (e.metaKey || e.ctrlKey)) {
        e.preventDefault();
        if (!commandMenuOpen) markCommandMenuOpen();
        preloadCommandMenu();
        setCommandMenuMounted(true);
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
  }, [commandMenuOpen, openCommandMenu]);

  React.useImperativeHandle(ref, () => ({ open: openCommandMenu }), [
    openCommandMenu,
  ]);
  return commandMenuMounted ? (
    <React.Suspense fallback={null}>
      <GlobalCommandMenu
        open={commandMenuOpen}
        onOpenChange={setCommandMenuOpen}
      />
    </React.Suspense>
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

function RootDocument({ children }: { children: React.ReactNode }) {
  // Hosted Apple workspaces inherit the unified Sunroom Hybrid theme.
  const nativeWorkspace = Route.useSearch({
    select: (search) => search.nativeWorkspace,
  });
  return (
    // The appearance script sets `data-theme` and the browser chrome tint
    // before hydration.
    <html
      lang="en"
      data-hosted-workspace={nativeWorkspace}
      suppressHydrationWarning
    >
      <head>
        <script dangerouslySetInnerHTML={{ __html: appearanceScript }} />
        <HeadContent />
      </head>
      <body>
        <HydrationBoundary>{children}</HydrationBoundary>
        <Scripts />
      </body>
    </html>
  );
}

// The stable children keep their SSR markup when the boundary becomes interactive.
function HydrationBoundary({ children }: { children: React.ReactNode }) {
  const hydrated = useHydrated();
  return (
    <div
      className="contents"
      inert={!hydrated}
      data-hydrating={hydrated ? undefined : ""}
    >
      {children}
    </div>
  );
}
