import { AsyncLocalStorage } from "node:async_hooks";

import * as Sentry from "@sentry/cloudflare";

import { isBrowserOperationPath } from "~/lib/browser-operation-path";
import { DOORBELL_PATH } from "~/lib/doorbell";
import { httpRouteTemplate } from "~/lib/http-route-template";
import {
  OPERATION_HEADER,
  operationTraceAttributes,
  operationTraceName,
} from "~/lib/operation-observability-format";
import { observeResponseBody } from "~/lib/response-body-observer";
import { deferWasmMetrics } from "~/lib/wasm-metrics";
import {
  getSourceRelease,
  runWithExecutionCtx,
  withCfEnv,
} from "~/server/cf-env";
import {
  requestOperations,
  serverTimingHeader,
  withDatabaseRequestMetrics,
} from "~/server/db/db-observability";
import {
  withMemberFreshness,
  memberWriteCookie,
} from "~/server/db/freshness/member-marker";
import { withRequestDb } from "~/server/db/request-scope";
import {
  reportServerError,
  withErrorReporting,
} from "~/server/errors/report-error";
import { withUnhandledErrorBody } from "~/server/errors/unhandled-error-body";
import {
  appleClientUpdateError,
  appleClientUpdateRequired,
} from "~/server/http/apple-client-gate";
import {
  isMaintenanceMode,
  maintenanceResponse,
} from "~/server/http/maintenance";
import { withRequestMemo } from "~/server/http/request-memo";
import { classifyHttpWorkload } from "~/server/http/workload";
import { testDurationOverrideMs } from "~/server/lib/test-duration-override";
import { withHttpRequestTrace } from "~/server/observability/http-request";
import {
  memoryCheckpoint,
  withWorkerInvocation,
} from "~/server/observability/isolate-activity";
import {
  createLogger,
  originalLoggedError,
  withLogContext,
} from "~/server/observability/log";
import {
  type AppSpan,
  getRequestId,
  withManualTrace,
  withTrace,
} from "~/server/observability/tracing";
import { recordWorkerDbOperationMetric } from "~/server/worker/db-operation-metric";
import {
  FORWARD_ID_HEADER,
  forwardMcpRequest,
  isForwardedMcpRequest,
  isPlacedRequest,
  MCP_PATH,
  PLACED_PATH,
  placedEventCorrelation,
  placedEventSchema,
  shouldForwardMcp,
  stripInternalMcpHeaders,
  withPlacement,
} from "~/server/worker/placed";
import { runPlacedQueue } from "~/server/worker/queue";
import {
  TELEMETRY_SCHEMA_VERSION,
  withHtmlNoCache,
  withResponseDiagnostics,
} from "~/server/worker/response-headers";
import { runPlacedScheduled } from "~/server/worker/scheduled";
import { resolveWorkerName } from "~/server/worker/worker-name";
import { withPlacedRunServices } from "~/server/workflows/runs/hosted-coordinator";

// A selected protocol's first evaluation is caught by the invocation failure
// policy. A rejected ESM evaluation stays failed; clearing a promise is not recovery.
function moduleLoader<T>(name: string, load: () => Promise<T>) {
  let pending: Promise<T> | undefined;
  let state = "uninitialized";
  return () =>
    withTrace(name, (span) => {
      span.setAttribute("cubby.module.import_state", state);
      pending ??= (() => {
        state = "pending";
        return load().then(
          (module) => {
            state = "ready";
            return module;
          },
          (error) => {
            state = "failed";
            throw error;
          },
        );
      })();
      return pending;
    });
}
const getHandler = moduleLoader(
  "cf.importHandler",
  () => import("@tanstack/react-start/server-entry"),
);
const getBrowserOperation = moduleLoader(
  "cf.importBrowserOperation",
  () => import("~/server/operation-runtime/browser-operation-dispatch"),
);
const getOperationObservability = moduleLoader(
  "cf.importOperationObservability",
  () => import("~/lib/operation-observability"),
);
const publicDiscoveryRoutes = new Map([
  [
    "/.well-known/apple-app-site-association",
    () => import("~/server/http/routes/well-known/apple-app-site-association"),
  ],
  [
    "/.well-known/oauth-protected-resource",
    () => import("~/server/http/routes/well-known/oauth-protected-resource"),
  ],
]);

// Per-request holder for the console.error-intercepted error, scoped via
// AsyncLocalStorage — mirrors withRequestDb's per-request pool store in
// server/db.ts. Workers reuse one isolate across concurrent in-flight
// requests, so a plain module-level `let` here would let request B's
// console.error reset/overwrite the value across an await before request A
// reads it, dropping A's real error or shipping B's as A's.
const interceptedErrorStore = new AsyncLocalStorage<{
  error: Error | null;
}>();

// oxlint-disable-next-line eslint/no-console -- Intercepts console.error to capture logged errors per request.
const _origError = console.error;
// oxlint-disable-next-line eslint/no-console -- Intercepts console.error to capture logged errors per request.
console.error = (...args: unknown[]) => {
  const holder = interceptedErrorStore.getStore();
  if (holder) {
    // `createLogger` passes errors inside its fields bag, so look one level in.
    for (const arg of args) {
      const directError = originalLoggedError(arg);
      if (directError) {
        holder.error = directError;
      } else if (arg instanceof Object) {
        for (const value of Object.values(arg)) {
          const error = originalLoggedError(value);
          if (error) holder.error = error;
        }
      }
    }
  }
  _origError(...args);
};

const log = createLogger("cf-server");

let fetchInvocationOrdinal = 0;

type HttpContext = {
  waitUntil(promise: Promise<unknown>): void;
  readonly exports?: object;
};

export function dispatchPublicDiscovery(request: Request, url: URL) {
  // Keep normalization, other methods, and native-client refusals in Start.
  // These exact GETs have no route middleware. The global CSRF and private
  // cache middleware apply only to server functions.
  if (request.method !== "GET") return;
  const load = publicDiscoveryRoutes.get(url.pathname);
  if (!load || appleClientUpdateRequired(request.headers)) return;

  return (async () => {
    try {
      request.signal.throwIfAborted();
      const result = await withHttpRequestTrace(request, "router", async () => {
        const { handlers } = await load();
        request.signal.throwIfAborted();
        const response = await handlers.GET({ request, params: {} });
        return { response };
      });
      return result.response;
    } catch (error) {
      // Use the same error response and reporting path as a Start route failure.
      const { handleStartError } = await import("@tanstack/react-start/server");
      return handleStartError(error);
    }
  })();
}

async function invokeApplication(
  request: Request,
  url: URL,
): Promise<Response> {
  if (url.pathname === DOORBELL_PATH)
    return withTrace("cf.doorbell", async () =>
      (await import("~/server/http/doorbell")).handleDoorbellUpgrade(request),
    );
  if (isBrowserOperationPath(url.pathname)) {
    const module = await getBrowserOperation();
    return module.handleBrowserOperationDispatch(request);
  }
  const discovery = dispatchPublicDiscovery(request, url);
  if (discovery) return discovery;
  const module = await getHandler();
  return module.default.fetch(request);
}

async function dispatchHttp(
  request: Request,
  env: Env,
  url: URL,
  invokeApp: (request: Request, url: URL) => Promise<Response>,
): Promise<Response> {
  if (url.pathname === "/api/uploads")
    return withTrace("cf.r2UploadGrant", async () =>
      (await import("~/server/http/r2-grants")).handleR2UploadRequest(
        request,
        env,
      ),
    );
  if (url.pathname === "/api/media-grants")
    return withTrace("cf.r2DownloadGrant", async () =>
      (await import("~/server/http/r2-grants")).handleR2DownloadRequest(
        request,
        env,
      ),
    );
  if (
    ["/.well-known/caldav", "/.well-known/caldav/", "/api/caldav"].includes(
      url.pathname,
    ) ||
    url.pathname.startsWith("/api/caldav/")
  )
    return withTrace("cf.caldav", async () =>
      (
        await import("~/domains/calendar/server/repo/client")
      ).handleCalDavRequest(request),
    );
  if (
    (request.method === "GET" || request.method === "HEAD") &&
    url.pathname.startsWith("/api/calendar/")
  )
    return withTrace("cf.calendarFeed", async () => {
      const [{ createCalendarFeedHandler }, calendar] = await Promise.all([
        import("~/domains/calendar/server/service/feed"),
        import("~/domains/calendar/server/repo/client"),
      ]);
      return createCalendarFeedHandler(calendar.externalCalendarFeedStateFor)({
        request,
      });
    });
  if (url.pathname === MCP_PATH && shouldForwardMcp(request, env)) {
    const outdated = appleClientUpdateRequired(request.headers);
    if (outdated) {
      return new Response(JSON.stringify(appleClientUpdateError(outdated)), {
        status: 426,
        headers: {
          "Content-Type": "application/json",
          "Cache-Control": "private, no-store",
        },
      });
    }
    return withTrace("cf.mcpForward", () => forwardMcpRequest(request, env));
  }
  const forwardedMcp =
    url.pathname === MCP_PATH && isForwardedMcpRequest(request, env);
  const dispatchedRequest = forwardedMcp
    ? stripInternalMcpHeaders(request)
    : request;
  return withRequestDb(
    {
      mcp: classifyHttpWorkload(url.pathname) === "mcp",
      strong: env.HYPERDRIVE.connectionString,
      boundedStale: env.HYPERDRIVE_CACHED.connectionString,
      strongStatementTimeoutMs:
        testDurationOverrideMs(env.CUBBY_TEST_STRONG_STATEMENT_TIMEOUT_MS) ??
        (Number(env.HYPERDRIVE_STRONG_STATEMENT_TIMEOUT_MS) || undefined),
      boundedStaleStatementTimeoutMs: Number(
        env.HYPERDRIVE_CACHED_STATEMENT_TIMEOUT_MS,
      ),
      poolIdleTimeoutMs: testDurationOverrideMs(
        env.CUBBY_TEST_POOL_IDLE_TIMEOUT_MS,
      ),
    },
    () =>
      withMemberFreshness(() =>
        withRequestMemo(async () => {
          const response = await invokeApp(dispatchedRequest, url);
          const cookie = await memberWriteCookie();
          if (!cookie || response.status === 101) return response;
          const marked = new Response(response.body, response);
          marked.headers.append("set-cookie", cookie);
          return marked;
        }),
      ),
  );
}

async function finishResponse(
  response: Response,
  request: Request,
  env: Env,
  span: AppSpan,
  endSpan: () => void,
  handlerStartedAt: number,
  invocationOrdinal: number,
): Promise<Response> {
  const finishWasm = deferWasmMetrics();
  span.setAttribute("http.response.status_code", response.status);
  // Reconstructing an upgrade drops workerd's non-standard WebSocket slot.
  if (response.status === 101) {
    finishWasm();
    endSpan();
    return response;
  }
  // Frameworks can return a 500 after logging instead of throwing.
  // Retain its original diagnostic without buffering healthy streams.
  const interceptedError = interceptedErrorStore.getStore()?.error;
  let fallbackEventId: string | undefined;
  if (response.status >= 500 && interceptedError) {
    log.error("Unhandled error:", {
      error: interceptedError,
    });
    fallbackEventId = reportServerError(interceptedError, {
      requestId: getRequestId(request.headers),
    });
  }

  const responsePreparationStartedAt = performance.now();
  const workerName = resolveWorkerName(env);
  const correlatedResponse = withResponseDiagnostics(
    withHtmlNoCache(
      response.status >= 500 && interceptedError
        ? await withUnhandledErrorBody(response, interceptedError)
        : response,
    ),
    {
      requestId: getRequestId(request.headers),
      workerName,
      workerVersion: env.CF_VERSION_METADATA.id,
    },
  );
  if (
    new URL(request.url).pathname === MCP_PATH &&
    isForwardedMcpRequest(request, env)
  )
    withPlacement(request, correlatedResponse, env);
  span.setAttribute(
    "cubby.response.prepare.duration_ms",
    Math.round(performance.now() - responsePreparationStartedAt),
  );
  if (fallbackEventId)
    correlatedResponse.headers.set("x-sentry-event-id", fallbackEventId);
  if (correlatedResponse.status !== 101)
    correlatedResponse.headers.set(
      "server-timing",
      serverTimingHeader(
        performance.now() - handlerStartedAt,
        invocationOrdinal,
      ),
    );
  if (request.method === "HEAD") {
    finishWasm();
    span.setAttributes({
      "cubby.response.body.outcome": "empty",
      "cubby.response.stream.duration_ms": 0,
    });
    endSpan();
    return correlatedResponse;
  }
  // Captured by reference: a batch names its
  // operations as they run, after this returns.
  const operations = requestOperations();
  return observeResponseBody(correlatedResponse, (observation) => {
    finishWasm();
    if (operations.length > 0)
      span.setAttribute("cubby.operations", operations.join(" "));
    span.setAttributes({
      "cubby.response.body.outcome": observation.outcome,
      "cubby.response.stream.duration_ms": Math.round(observation.durationMs),
      "cubby.response.cancelled": observation.outcome === "cancelled",
    });
    if (observation.outcome === "error") {
      span.setError("response_stream_error");
    }
    endSpan();
  });
}

const PLACED_BACKGROUND_SLOW_MS = 10_000;

async function runPlacedEvent(request: Request, env: Env) {
  const event = placedEventSchema.parse(await request.json());
  const forwardId = request.headers.get(FORWARD_ID_HEADER) ?? undefined;
  const correlation = placedEventCorrelation(event);
  const workerName = resolveWorkerName(env);
  const startedAt = performance.now();
  Sentry.setTags({
    worker: workerName,
    ...(forwardId ? { forward_id: forwardId } : {}),
  });
  return withLogContext(
    {
      worker: workerName,
      ...(forwardId ? { forwardId } : {}),
      placedEvent: event.event,
      ...correlation,
    },
    async () => {
      // Emit a payload-free correlation log before executing so hard isolate
      // kills (exceededCpu / exceededMemory) can still be joined to the
      // caller's forwardId even when 1%-sampled traces are absent.
      log.info("placed_background_start", { event: event.event });
      try {
        // Keep getExecutionCtx() undefined (matching direct queue/cron invocations)
        // so afterResponse() awaits successor wakes before recovery tokens ack.
        const response = withPlacement(
          request,
          event.event === "queue"
            ? await runPlacedQueue(event.queue, event.messages, env, forwardId)
            : await runPlacedScheduled(event, env, forwardId),
          env,
        );
        const durationMs = Math.round(performance.now() - startedAt);
        // Caller-side `forwardToPlaced` already logs/reports failed or OOM-killed
        // forwards with `forwardId` + correlation, and Workers invocation logs
        // record every `/__internal/background` call; only warn on slow/failed runs.
        if (!response.ok || durationMs >= PLACED_BACKGROUND_SLOW_MS) {
          log.warn("placed_background_slow", {
            event: event.event,
            durationMs,
            status: response.status,
          });
        }
        return response;
      } catch (error) {
        // Preserve the callee's original stack before the caller sees only a
        // transport failure; partial execution remains possible.
        Sentry.captureException(error, {
          mechanism: { handled: false, type: "auto.http.cloudflare" },
          captureContext: {
            tags: {
              worker: workerName,
              ...(forwardId ? { forward_id: forwardId } : {}),
            },
            contexts: {
              background_execution: {
                event: event.event,
                ...(forwardId ? { forward_id: forwardId } : {}),
                duration_ms: Math.round(performance.now() - startedAt),
                execution_outcome: "unknown",
                ...correlation,
              },
            },
          },
        });
        throw error;
      }
    },
  );
}

/** Owns HTTP routing and body lifetime; the platform entry only adapts events. */
export async function handleHttpRequest(
  request: Request,
  env: Env,
  ctx: HttpContext,
  options?: {
    invokeApp?: (request: Request, url: URL) => Promise<Response>;
  },
): Promise<Response> {
  if (new URL(request.url).pathname === PLACED_PATH)
    return isPlacedRequest(request, env)
      ? withPlacedRunServices(ctx, () => runPlacedEvent(request, env))
      : new Response("Not found", { status: 404 });
  const startedAt = performance.now();
  const invocationOrdinal = ++fetchInvocationOrdinal;
  const url = new URL(request.url);
  const requestId = getRequestId(request.headers);
  const workerName = resolveWorkerName(env);
  const forwardedMcp =
    url.pathname === MCP_PATH && isForwardedMcpRequest(request, env);
  const forwardId = forwardedMcp
    ? (request.headers.get(FORWARD_ID_HEADER) ?? undefined)
    : undefined;
  const startTraceContext =
    url.pathname.startsWith("/_serverFn/") &&
    request.headers.has(OPERATION_HEADER)
      ? (await getOperationObservability()).readOperationTraceContext(
          request.headers,
        )
      : undefined;
  const routeTemplate = httpRouteTemplate(url.pathname, {
    serverFunction: startTraceContext !== undefined,
  });
  let responseStatus = 500;
  const workload = classifyHttpWorkload(url.pathname, request.headers);
  return withLogContext(
    {
      worker: workerName,
      ...(requestId ? { requestId } : {}),
      ...(forwardId ? { forwardId } : {}),
      route: routeTemplate,
      workload,
    },
    () =>
      withCfEnv(env, () =>
        runWithExecutionCtx(
          ctx,
          () =>
            withWorkerInvocation(
              "cf.app.entry",
              (entrySpan) =>
                withDatabaseRequestMetrics(
                  entrySpan,
                  async () => {
                    const declaredBytes = Number(
                      request.headers.get("content-length"),
                    );
                    if (
                      Number.isSafeInteger(declaredBytes) &&
                      declaredBytes >= 1024 * 1024
                    )
                      memoryCheckpoint("worker.http.large", { declaredBytes });
                    Sentry.setTags({
                      worker: workerName,
                      ...(requestId ? { request_id: requestId } : {}),
                      ...(forwardId ? { forward_id: forwardId } : {}),
                      route: routeTemplate,
                      workload,
                    });
                    const readyResponse = await withErrorReporting(async () => {
                      try {
                        if (isMaintenanceMode(env))
                          return withResponseDiagnostics(
                            maintenanceResponse(request),
                            {
                              requestId: getRequestId(request.headers),
                              workerName,
                              workerVersion: env.CF_VERSION_METADATA.id,
                            },
                          );
                        return await interceptedErrorStore.run(
                          { error: null },
                          () =>
                            withManualTrace(
                              startTraceContext
                                ? `cf.fetch.${operationTraceName(startTraceContext)}`
                                : "cf.fetch",
                              async (span, endSpan) => {
                                const handlerStartedAt = performance.now();
                                const response = await withTrace(
                                  "cf.handler",
                                  () =>
                                    dispatchHttp(
                                      request,
                                      env,
                                      url,
                                      options?.invokeApp ?? invokeApplication,
                                    ),
                                );
                                return finishResponse(
                                  response,
                                  request,
                                  env,
                                  span,
                                  endSpan,
                                  handlerStartedAt,
                                  invocationOrdinal,
                                );
                              },
                              {
                                "http.request.method": request.method,
                                "http.route": routeTemplate,
                                "server.address": url.hostname,
                                "service.version": env.CF_VERSION_METADATA.id,
                                "cloudflare.worker.version.tag":
                                  env.CF_VERSION_METADATA.tag,
                                "cloudflare.worker.version.timestamp":
                                  env.CF_VERSION_METADATA.timestamp,
                                "cubby.telemetry.schema_version":
                                  TELEMETRY_SCHEMA_VERSION,
                                "cubby.worker": workerName,
                                "cubby.workload": workload,
                                ...(forwardId
                                  ? { "cubby.forward.id": forwardId }
                                  : {}),
                                "cloudflare.ray_id": requestId,
                                ...operationTraceAttributes(startTraceContext),
                              },
                            ),
                        );
                      } catch (error) {
                        if (
                          url.pathname === MCP_PATH &&
                          request.signal.aborted
                        ) {
                          return withResponseDiagnostics(
                            new Response(null, {
                              status: 499,
                              headers: { "cache-control": "no-store" },
                            }),
                            {
                              requestId: getRequestId(request.headers),
                              workerName,
                              workerVersion: env.CF_VERSION_METADATA.id,
                            },
                          );
                        }
                        const eventId = reportServerError(error, {
                          requestId: getRequestId(request.headers),
                        });
                        log.error("Worker request failed", { error });
                        const detail =
                          error instanceof Error
                            ? `${error.name}: ${error.message}\n${error.stack ?? ""}`
                            : String(error);
                        const response = withResponseDiagnostics(
                          new Response(detail, {
                            status: 500,
                            headers: {
                              "cache-control": "no-store",
                              "content-type": "text/plain; charset=utf-8",
                            },
                          }),
                          {
                            requestId: getRequestId(request.headers),
                            workerName,
                            workerVersion: env.CF_VERSION_METADATA.id,
                          },
                        );
                        if (eventId)
                          response.headers.set("x-sentry-event-id", eventId);
                        return response;
                      }
                    }, request.headers);
                    responseStatus = readyResponse.status;
                    entrySpan.setAttributes({
                      "http.response.status_code": readyResponse.status,
                      "cubby.response.ready.duration_ms": Math.round(
                        performance.now() - startedAt,
                      ),
                    });
                    return readyResponse;
                  },
                  (dbMetrics) => {
                    if (
                      dbMetrics.queryCount > 0 ||
                      dbMetrics.acquireCount > 0 ||
                      responseStatus >= 500
                    ) {
                      recordWorkerDbOperationMetric(
                        {
                          route: `${request.method} ${routeTemplate}`,
                          workload,
                          status: String(responseStatus),
                          statusCode: responseStatus,
                          operations: requestOperations().join(" "),
                          release: getSourceRelease(env).commit,
                          worker: workerName,
                          durationMs: Math.max(
                            0,
                            Math.round(performance.now() - startedAt),
                          ),
                          metrics: dbMetrics,
                        },
                        env.TELEMETRY,
                      );
                    }
                  },
                ),
              {
                "http.request.method": request.method,
                "http.route": routeTemplate,
                "cubby.worker": workerName,
                "cubby.worker.invocation_ordinal": invocationOrdinal,
                "cubby.worker.first_invocation": invocationOrdinal === 1,
                "cloudflare.ray_id": requestId,
                "service.version": env.CF_VERSION_METADATA.id,
                "cubby.telemetry.schema_version": TELEMETRY_SCHEMA_VERSION,
                "cubby.workload": workload,
                ...(forwardId ? { "cubby.forward.id": forwardId } : {}),
              },
            ),
          url.origin,
        ),
      ),
  );
}
