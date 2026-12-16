// oxlint-disable-next-line typescript/triple-slash-reference -- Wrangler emits this ambient worker declaration without a module export.
/// <reference path="./cloudflare-workers.d.ts" />
/**
 * @cubby/worker-tracing
 *
 * Minimal custom-span helper over the `cloudflare:workers` `tracing.enterSpan`
 * API, plus a minimal structured logger. apps/web's `withTrace` delegates to the
 * same span core (`./span`), so there is one implementation.
 *
 * Spans created here auto-nest under the request's root span (and, across a
 * service-binding subrequest, under the calling worker's trace — the CF platform
 * propagates context automatically), and persist in Workers Observability.
 * Requires `observability.traces.enabled` in cloudflare.config.ts and
 * a `compatibilityDate >= 2026-06-16`.
 *
 * `enterSpan` ends the span when the callback returns *or its returned promise
 * settles*, which covers every call site here — including work handed to
 * `waitUntil`, as long as it stays awaited inside the callback. If a span ever
 * needs to outlive its callback (returning a `ReadableStream` to the client and
 * measuring until it is consumed, rather than awaiting it), that is what
 * `tracing.startActiveSpan` + `span.end()` are for. Nothing needs it today.
 *
 * The `cloudflare:workers` import is resolved LAZILY and tolerantly: on workerd
 * it's present; under Node (vitest / any non-worker context) the import throws
 * and we fall back to a no-op span so `fn` still runs. That keeps this safe to
 * import from code that's also unit-tested in Node.
 */

import {
  type CfTracing,
  enterSpan,
  NOOP_TRACE_SPAN,
  type SpanAttr,
  type TraceSpan,
} from "./span";

export { CUBBY_SENTRY_DSN } from "./sentry-dsn";
export {
  type CfSpan,
  type CfTracing,
  enterInvocationSpan,
  enterManualSpan,
  enterSpan,
  enterSynchronousManualSpan,
  type EnterSpanOptions,
  NOOP_TRACE_SPAN,
  type SpanAttr,
  type TraceSpan,
  wrapCfSpan,
} from "./span";
export {
  createLogger,
  getLogContext,
  isStructuredLogPayload,
  type LogFields,
  type Logger,
  type LogLevel,
  type LogObserver,
  type ObservedLogEntry,
  originalLoggedError,
  setLogContext,
  setLogObserver,
  withLogContext,
} from "./log";

/** The span surface `withSpan` callers use. */
export type WorkerSpan = TraceSpan;

// Cached after the first attempt; `null` = checked and absent (non-worker).
let cfTracing: CfTracing | null | undefined;
/** Resolve before constructing adapters whose callbacks must start synchronously. */
export async function loadWorkerTracing(): Promise<CfTracing | null> {
  if (cfTracing !== undefined) return cfTracing;
  try {
    // A variable specifier plus @vite-ignore: Vite's import analysis (web UI
    // tests, a Vite-built worker) must not try to resolve the runtime-only
    // module; a string literal is still analyzed. workerd resolves it at runtime.
    const specifier = "cloudflare:workers";
    const mod: { tracing: CfTracing } = await import(
      /* @vite-ignore */ specifier
    );
    cfTracing = mod.tracing;
  } catch {
    cfTracing = null;
  }
  return cfTracing;
}

/**
 * Run `fn` inside a custom trace span. Applies any `attributes`, and on throw
 * records the error as attributes (the CF `Span` has no status/exception API),
 * then rethrows. The span ends automatically when the returned promise settles.
 * Undefined attribute values are skipped. When no CF tracing runtime is present
 * (Node tests), `fn` runs without a span.
 */
export async function withSpan<T>(
  name: string,
  fn: (span: WorkerSpan) => Promise<T>,
  attributes?: Record<string, SpanAttr>,
): Promise<T> {
  const tracing = await loadWorkerTracing();
  if (!tracing) return fn(NOOP_TRACE_SPAN);
  return enterSpan(tracing, name, fn, {
    attributes,
    // Downstream workers keep the message too: they have no app-level
    // redaction concern and it is the fastest way to read a failed span.
    onError: (span, error) => {
      span.setAttribute(
        "error.message",
        error instanceof Error ? error.message : String(error),
      );
    },
  });
}

/** The subset of Hono's `app` surface this helper needs — kept structural
 * (not imported from `hono`) so this package stays dependency-light. */
export interface ErrorCapturingApp {
  onError(handler: (err: Error) => Response | Promise<Response>): void;
}

/**
 * Registers a Hono `onError` handler that reports the error via `capture`
 * before returning a generic 500.
 *
 * Hono catches route throws internally and returns a response *without*
 * rethrowing — so wrapping `fetch` in `Sentry.withSentry(...)` alone is not
 * enough: its auto-capture only fires on a throw that escapes `fetch`, which
 * never happens once Hono has swallowed it. `apps/web/src/server/worker/cf-server.ts` works
 * around the equivalent gap (Nitro's handler) by inspecting the response
 * status after the fact; this is the same fix for a Hono app.
 *
 * Framework-free: takes a plain `capture` callback (pass
 * `Sentry.captureException`) rather than depending on `@sentry/cloudflare` or
 * `hono` directly, keeping this package's dependency footprint at zero.
 */
export function registerSentryErrorCapture(
  app: ErrorCapturingApp,
  capture: (err: Error) => void,
  message = "Internal Server Error",
): void {
  app.onError((err) => {
    capture(err);
    return new Response(message, { status: 500 });
  });
}
