/**
 * SSR-only stand-in for `@sentry/tanstackstart-react` on Cloudflare Workers.
 *
 * `cfWorkerStubs` redirects the SSR environment here in development and
 * production. The browser still loads the original package.
 *
 * Why: that package's server half re-exports `@sentry/node`, which drags
 * `@sentry/node-core`, `@sentry/opentelemetry`, `@sentry/server-utils`, seven
 * `@opentelemetry/*` packages, `require-in-the-middle` and
 * `import-in-the-middle` into the worker — ~600 KiB of Node-only code welded
 * into the eager root chunk, none of which can run on workerd. The worker's
 * real SDK is `@sentry/cloudflare`, initialised by `withSentry` in
 * `cf-server.ts`.
 *
 * This must export every binding the SSR graph reaches:
 *   - `captureException` — server workflow handlers, components/route-error.tsx.
 *     Genuinely used on the server; forwards to the Cloudflare SDK, which
 *     shares `@sentry/core`'s scope with the `withSentry` init.
 *   - `captureMessage` — catch-up.service.ts warnings. Same forwarding.
 *   - `addBreadcrumb` — router recovery diagnostics. The listener is client-only;
 *     forwarding keeps the isomorphic module's SDK surface consistent.
 *   - `getClient` — report-error.ts returns a Sentry event id only when the
 *     installed client will send it; on the worker that is the
 *     `@sentry/cloudflare` client `withSentry` installs.
 *   - `init` — router.tsx, behind `if (!router.isServer)`, so it is never
 *     called during SSR; this exists only so the module shape matches.
 *   - `wrapFetchWithSentry` — server.ts, behind `isCfBuild ? … : …`, so also
 *     never called in this build. Identity is the correct fallback regardless:
 *     `withSentry` already wraps the worker's fetch.
 *   - `_INTERNAL_wrapServerEntryWithSentryTunnel` — `@sentry/tanstackstart-react`
 *     ≥11.10 wires TanStack Start's default server entry through this. On CF,
 *     identity is correct: `withSentry` already wraps the worker fetch and the
 *     Node tunnel route does not apply.
 *   - `setTunnelRoute` — the build plugin invokes this even without a tunnel;
 *     Cubby does not configure one for its Cloudflare Worker.
 *
 * Adding a new `Sentry.*` call to isomorphic or server code means adding it
 * here too. vite.config.ts fails the SSR build on IMPORT_IS_UNDEFINED so a
 * missing export can't ship as `undefined is not a function` on the error path.
 */
export {
  addBreadcrumb,
  captureException,
  captureMessage,
  continueTrace,
  getActiveSpan,
  getClient,
  logger,
  setUser,
  startSpan,
  withScope,
} from "@sentry/cloudflare";

type SentryBrowserApi = typeof import("@sentry/tanstackstart-react");
type SentryInitOptions = Parameters<SentryBrowserApi["init"]>[0];
/** No-op: client-only, guarded by `!router.isServer` in router.tsx. */
export function init(_options?: SentryInitOptions): void {}

/** No-op: client-only, guarded by `isProd` and `!router.isServer` in router.tsx. */
export function tanstackRouterBrowserTracingIntegration(
  _router: unknown,
  _options?: Record<string, unknown>,
): { name: string; setup(): void } {
  return { name: "BrowserTracing", setup() {} };
}

/** Identity: the worker's fetch is already wrapped by `withSentry`. */
export function wrapFetchWithSentry<T>(handler: T): T {
  return handler;
}

/** Identity: CF already wraps fetch; the Sentry tunnel route is Node SSR wiring. */
export function _INTERNAL_wrapServerEntryWithSentryTunnel<T>(entry: T): T {
  return entry;
}

/** The Worker does not support the Sentry managed tunnel. */
export function setTunnelRoute(tunnel?: unknown): void {
  if (tunnel !== undefined) {
    throw new Error("Sentry managed tunnels are not supported on the Worker");
  }
}
