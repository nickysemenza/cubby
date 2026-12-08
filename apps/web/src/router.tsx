import { SENTRY_DATA_COLLECTION } from "@cubby/worker-tracing/sentry-data-collection";
import { CUBBY_SENTRY_DSN } from "@cubby/worker-tracing/sentry-dsn";
import * as Sentry from "@sentry/tanstackstart-react";
import { createRouter } from "@tanstack/react-router";
import { setupRouterSsrQueryIntegration } from "@tanstack/react-router-ssr-query";

import { installEntityMetadataTransport } from "~/entity/metadata-transport";
import { RoutePending } from "~/entity/navigation/route-pending";
import { installSsrQueryDeduplication } from "~/integrations/tanstack-query/ssr-dehydrate-intern";
import { SENTRY_RELEASE_META } from "~/lib/build-metadata";
import {
  installStaleAssetRecovery,
  isReportableAssetFailure,
  recoverFromStaleAsset,
} from "~/lib/deploy-recovery";
import { isSupersededViewTransitionError } from "~/lib/error-utils";
import { installJsProfiler } from "~/lib/perf/js-self-profile";
import { installNavigationTracker } from "~/lib/perf/navigation-tracker";
import { sentryEnvironment } from "~/lib/sentry-environment";
import { normalizeSentryFrames } from "~/lib/sentry-frames";
import { SENTRY_IGNORED_ERRORS } from "~/lib/sentry-noise";
import { scrubSentryEvent } from "~/lib/sentry-scrub";
import { RouteErrorComponent } from "~/ui/primitives/route-error";
import { RouteNotFound } from "~/ui/primitives/route-not-found";

import * as TanstackQuery from "./integrations/tanstack-query/root-provider";
import { routeTree } from "./routeTree.gen";

export const getRouter = () => {
  const rqContext = TanstackQuery.getContext();

  const router = createRouter({
    routeTree,
    context: {
      ...rqContext,
    },

    defaultPreload: "intent",
    defaultPreloadDelay: 120,
    // We use TanStack Query as the data cache (see setupRouterSsrQueryIntegration).
    // Setting the router's own preload stale time to 0 hands freshness back to
    // React Query: loaders run on every preload and ensureQueryData consults
    // RQ's staleTime, instead of the router short-circuiting with its own cache.
    defaultPreloadStaleTime: 0,
    // Preserve scroll position across back/forward navigation (long list pages).
    scrollRestoration: true,
    defaultErrorComponent: RouteErrorComponent,
    defaultNotFoundComponent: RouteNotFound,
    // Route-transition skeleton instead of a blank flash. Thresholds chosen so
    // preloaded (instant) navs show nothing, only genuinely-not-ready ones do;
    // pendingMinMs holds it long enough to avoid a flicker once shown.
    defaultPendingComponent: RoutePending,
    defaultPendingMs: 350,
    defaultPendingMinMs: 150,
  });

  // Initialize Sentry on client only. Dev keeps error reporting but drops
  // tracing and console-breadcrumb capture — each turns a busy moment into a
  // multi-second main-thread freeze in dev, because browser tracing builds an
  // O(n²) span tree from React 19's dev per-render `performance.measure`
  // entries (see below). Prod keeps both; its React build emits no such
  // measures.
  //
  // Session Replay is deliberately NOT enabled. `replayIntegration()` bundles
  // the full rrweb recorder into the eager entry chunk (~60 KiB gzip on every
  // first paint, sign-in page included) — too steep for a single-user app.
  // Errors and tracing don't depend on it.
  if (!router.isServer) {
    // Server-rendered by the root route from the Worker's release values.
    const release = document.querySelector<HTMLMetaElement>(
      `meta[name="${SENTRY_RELEASE_META}"]`,
    )?.content;

    // Must be installed before a user can request a lazy route chunk. A tab
    // left open across a deploy gets one reload per release onto the new build.
    installStaleAssetRecovery({
      release,
      recordDecision: (decision) => {
        Sentry.addBreadcrumb({
          category: "stale-asset.recovery",
          message: "Stale asset recovery decision",
          level: "info",
          data: { decision, online: navigator.onLine },
        });
      },
    });

    const isProd = import.meta.env.PROD;
    Sentry.init({
      dsn: CUBBY_SENTRY_DSN,
      // E2E uses the production bundle but installs this flag before client
      // scripts run. Disabling the SDK here keeps test events out of Sentry
      // without Playwright routing, which disables the browser HTTP cache.
      enabled:
        !("__CUBBY_E2E_DISABLE_SENTRY__" in window) &&
        (!import.meta.env.CUBBY_LOCAL_RUNTIME ||
          import.meta.env.CUBBY_LOCAL_TELEMETRY),
      dataCollection: SENTRY_DATA_COLLECTION,
      release,
      environment: sentryEnvironment(
        window.location.origin,
        isProd ? "production" : "development",
      ),
      // Drop known-noise messages before send — free-plan quota hygiene.
      ignoreErrors: SENTRY_IGNORED_ERRORS,
      // Keep the scrubber as defense in depth for manually attached request
      // data, even though the SDK no longer sends default PII.
      beforeSend: (event, hint) => {
        // Historical Safari cancellation from the removed View Transitions
        // integration. Keep this exact; other AbortErrors stay actionable.
        if (isSupersededViewTransitionError(hint.originalException)) {
          return null;
        }
        // A missing chunk, stylesheet or WASM module after a deploy is
        // resolved by the pending reload, wherever the failure surfaced.
        if (
          !isReportableAssetFailure(
            recoverFromStaleAsset(hint.originalException),
          )
        ) {
          return null;
        }
        return scrubSentryEvent(normalizeSentryFrames(event));
      },
      // Request spans are owned by Cloudflare; Sentry captures errors only.
      tracesSampler: () => 0,
      integrations: [],
      // Don't record console output as breadcrumbs in dev — capturing hundreds
      // of warnings per second is the work that balloons into the freeze.
      beforeBreadcrumb: isProd
        ? undefined
        : (breadcrumb) =>
            breadcrumb.category === "console" ? null : breadcrumb,
    });
    installNavigationTracker(router);

    // Dev-only on-demand CPU profiler: `await __jsProfile(5000)` in the console.
    if (!isProd) installJsProfiler();
  }

  setupRouterSsrQueryIntegration({
    router,
    queryClient: rqContext.queryClient,
  });
  installEntityMetadataTransport(router);
  installSsrQueryDeduplication(router);

  return router;
};
