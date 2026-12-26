import type { QueryClient } from "@tanstack/react-query";
import {
  createRootRouteWithContext,
  HeadContent,
  redirect,
  retainSearchParams,
  Scripts,
} from "@tanstack/react-router";
import type * as React from "react";
import { z } from "zod";

import { RouteErrorComponent, RouteNotFound } from "#web/route-chrome";
import { RootComponent } from "#web/route-page/shell/ui/root-shell";
import { earlyListReadScript } from "~/integrations/tanstack-query/early-list-read";
import { getClientAuthed, getGuardSession } from "~/lib/auth-guard";
import {
  buildMetadataQueryOptions,
  SENTRY_RELEASE_META,
} from "~/lib/build-metadata";
import { appearanceScript } from "~/lib/hooks/use-appearance";
import { useHydrated } from "~/lib/hooks/use-hydrated";
import { isNativeWorkspacePage } from "~/lib/native-workspace";

import appCss from "../styles.css?url";

interface MyRouterContext {
  queryClient: QueryClient;
}

const workspaceSearch = z.object({
  nativeWorkspace: z
    .enum(["run-evidence", "connections", "work", "explore", "records"])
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
      !isNativeWorkspacePage(location.pathname, search.nativeWorkspace) &&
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
      // Hosted records keep the ordinary web layout, so they are not a
      // `data-hosted-workspace`.
      data-hosted-workspace={
        nativeWorkspace === "records" ? undefined : nativeWorkspace
      }
      data-hosted-records={nativeWorkspace === "records" ? "" : undefined}
      suppressHydrationWarning
    >
      <head>
        <script dangerouslySetInnerHTML={{ __html: appearanceScript }} />
        <script dangerouslySetInnerHTML={{ __html: earlyListReadScript }} />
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
