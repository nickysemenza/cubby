/** Cloudflare-native custom spans; non-Worker callers run without tracing. */
import * as asyncHooks from "node:async_hooks";

import * as Sentry from "@sentry/tanstackstart-react";
import { z } from "zod";

import { mapConcurrently } from "~/lib/concurrency-limiter";
import { withWasmMetrics } from "~/lib/wasm-metrics";
import {
  type CfTracing,
  enterInvocationSpan,
  enterManualSpan,
  enterSpan,
  enterSynchronousManualSpan,
  NOOP_TRACE_SPAN,
  type SpanAttr,
  type TraceSpan,
  wrapCfSpan,
} from "~/server/observability/span";

type WasmMemorySnapshotProvider = () => Record<string, number>;
let wasmMemorySnapshotProvider: WasmMemorySnapshotProvider | undefined;

/** Register the server WASM memory telemetry collector for invocation spans. */
export function setWasmMemorySnapshotProvider(
  provider: WasmMemorySnapshotProvider,
): void {
  wasmMemorySnapshotProvider = provider;
}

export function wasmMemorySnapshot() {
  try {
    return wasmMemorySnapshotProvider?.() ?? {};
  } catch {
    return { wasmSampleFailed: true };
  }
}

declare const __CF_WORKERS__: boolean | undefined;
const isCloudflareWorkerBuild = (
  // oxlint-disable-next-line unicorn/no-typeof-undefined -- compile-time Vite define absent under Node/Vitest.
  flag: boolean | undefined = typeof __CF_WORKERS__ === "undefined"
    ? undefined
    : __CF_WORKERS__,
): flag is true => flag === true;
const IS_CF = isCloudflareWorkerBuild();

const cfRuntimeModuleSchema = z.object({
  tracing: z.custom<CfTracing>(),
});

// Lazily import the runtime built-in only in the CF bundle. The specifier is
// indirected + `@vite-ignore`d so `vite dev` (Node, which can't resolve
// `cloudflare:workers`) never tries to — the IS_CF branch is dead there anyway.
let cfTracing: CfTracing | undefined;
/** Read only inside a Worker invocation. Never cache span identity across awaits. */
export function activeWorkerTrace() {
  const span = cfTracing?.getActiveSpan?.();
  const traceId = span?.spanContext?.().traceId;
  // Neither isTraced nor traceFlags reports the head sampling decision.
  return traceId ? { traceId } : undefined;
}

const getCfTracing = async (): Promise<CfTracing> => {
  if (!cfTracing) {
    const specifier = "cloudflare:workers";
    const mod = cfRuntimeModuleSchema.parse(
      await import(/* @vite-ignore */ specifier),
    );
    cfTracing = mod.tracing;
  }
  return cfTracing;
};

/**
 * Unified trace naming conventions
 */
export const TraceNames = {
  // HTTP routes
  route: (method: string, path: string) => `${method} ${path}`,

  mcp: (tool: string) => `mcp.tool.${tool}`,

  api: (service: string, operation: string) => `api.${service}.${operation}`,

  wasm: (operation: string) => `wasm.${operation}`,

  service: (service: string, operation: string) =>
    `service.${service}.${operation}`,

  db: (operation: string) => `db.${operation}`,

  // Background jobs (queue delivery, inline dispatch, and the dev drain all
  // funnel through processBackgroundJob, so the kind is the grouping key).
  job: (kind: string) => `job.${kind}`,
} as const;

/**
 * Minimal span surface our call sites use. Thrown errors are marked by
 * {@link withTrace}; callers only need `setError` for non-throwing failures
 * (for example, a rejected Start result).
 */
export type AppSpan = TraceSpan;

interface TraceContext {
  run<R>(names: readonly string[], fn: () => R): R;
  getStore(): readonly string[] | undefined;
}

// Shared lib modules reach browser bundles, where Vite stubs node builtins.
const traceContext: TraceContext =
  typeof window === "undefined"
    ? new asyncHooks.AsyncLocalStorage<readonly string[]>()
    : { run: (_names, fn) => fn(), getStore: () => undefined };

/** Semantic owner survives intervening list, provider and database spans. */
export const databaseTraceCaller = (): string | undefined => {
  const names = [...(traceContext.getStore() ?? [])].reverse();
  return (
    names.find((name) =>
      /^(?:start\.(?:query|mutation|serverFn)|job\.|workflow\.|routine\.|run\.step|[A-Z]+ \/)/u.test(
        name,
      ),
    ) ?? names.find((name) => !name.startsWith("db."))
  );
};

const MAX_SPAN_ERROR_MESSAGE = 1_000;

const safeErrorAttributes = (
  error: unknown,
): { type: string; message?: string; code?: string } => {
  try {
    const type =
      error instanceof Error
        ? error.name || "Error"
        : typeof error === "string"
          ? "string"
          : "NonErrorThrow";
    let rawMessage: string | undefined;
    try {
      rawMessage =
        error instanceof Error
          ? error.message
          : typeof error === "string"
            ? error
            : String(error);
    } catch {
      // SILENT: null-prototype objects or hostile toString() must not replace the error.
      rawMessage = "[Unserializable error]";
    }
    let code: string | undefined;
    try {
      if (
        error &&
        typeof error === "object" &&
        "code" in error &&
        typeof error.code === "string"
      ) {
        code = error.code;
      }
    } catch {
      // SILENT: hostile getters on error objects must never mask the application exception.
    }
    return {
      type,
      ...(rawMessage
        ? {
            message: rawMessage.slice(0, MAX_SPAN_ERROR_MESSAGE),
          }
        : {}),
      ...(code ? { code } : {}),
    };
  } catch {
    // SILENT: span error enrichment must never throw over the original failure.
    return { type: "UnknownError" };
  }
};

const recordSpanErrorDetails = (span: TraceSpan, error: unknown): void => {
  if (!span.isRecording) return;
  const attrs = safeErrorAttributes(error);
  if (attrs.message) span.setAttribute("error.message", attrs.message);
  if (attrs.code) span.setAttribute("error.code", attrs.code);
};

const sentryOpForTrace = (name: string): string => {
  if (name === "db.acquire" || name === "db.connect") return "db.connect";
  if (name.startsWith("db.")) return "db.query";
  if (name.startsWith("start.query.") || name.startsWith("start.mutation."))
    return "rpc.server";
  if (name.startsWith("mcp.tool.")) return "mcp.tool";
  if (name.startsWith("api.")) return "http.client";
  if (name.startsWith("job.")) return "queue.process";
  if (name.startsWith("wasm.")) return "wasm";
  if (name.startsWith("cf.")) return "cf.worker";
  return "function";
};

const setSentryErrorAttributes = (
  sentrySpan: Sentry.Span,
  error: unknown,
): void => {
  if (!sentrySpan.isRecording()) return;
  const attrs = safeErrorAttributes(error);
  sentrySpan.setAttribute("error.type", attrs.type);
  if (attrs.message) sentrySpan.setAttribute("error.message", attrs.message);
  if (attrs.code) sentrySpan.setAttribute("error.code", attrs.code);
};

const wrapMirroredSpan = (
  cfSpan: AppSpan,
  sentrySpan: Sentry.Span,
): AppSpan => ({
  // Keep `isRecording` tied to the CF span so expensive work gated on it (such
  // as DB row-size JSON serialization) stays at CF's 1% rate rather than 5%.
  isRecording: cfSpan.isRecording,
  setAttribute: (key, value) => {
    cfSpan.setAttribute(key, value);
    if (value !== undefined) sentrySpan.setAttribute(key, value);
  },
  setAttributes: (attrs) => {
    cfSpan.setAttributes(attrs);
    for (const [key, value] of Object.entries(attrs)) {
      if (value !== undefined) sentrySpan.setAttribute(key, value);
    }
  },
  addLink: (link) => {
    cfSpan.addLink?.(link);
  },
  setError: (message) => {
    cfSpan.setError(message);
    sentrySpan.setStatus({ code: 2, message });
  },
  recordException: (error) => {
    cfSpan.recordException(error);
    setSentryErrorAttributes(sentrySpan, error);
  },
});

const runWithOptionalSentryChildSpan = <T>(
  name: string,
  cfSpan: AppSpan,
  fn: (span: AppSpan) => Promise<T>,
  attributes?: Record<string, SpanAttr>,
): Promise<T> => {
  // Mirror into Sentry only when the active transaction is already sampled
  // (keeps Sentry's 5% Worker sample rate unchanged while turning flat 1-span
  // transactions into full waterfalls).
  if (!Sentry.getActiveSpan()?.isRecording()) {
    return fn(cfSpan);
  }
  return Sentry.startSpan(
    {
      name,
      op: sentryOpForTrace(name),
      attributes,
    },
    async (sentrySpan) => {
      try {
        return await fn(wrapMirroredSpan(cfSpan, sentrySpan));
      } catch (error) {
        setSentryErrorAttributes(sentrySpan, error);
        throw error;
      }
    },
  );
};

/**
 * Run `fn` inside a Cloudflare span, mark thrown errors, and end it when work
 * settles. Outside Workers, run directly with a non-recording span (still
 * mirroring into Sentry if an active Sentry span is recording).
 */
export const withTrace = async <T>(
  name: string,
  fn: (span: AppSpan) => Promise<T>,
  attributes?: Record<string, SpanAttr>,
): Promise<T> => {
  return traceContext.run(
    [...(traceContext.getStore() ?? []), name],
    async () => {
      if (IS_CF) {
        return enterSpan(
          await getCfTracing(),
          name,
          (cfSpan) =>
            runWithOptionalSentryChildSpan(name, cfSpan, fn, attributes),
          {
            attributes,
            onError: recordSpanErrorDetails,
          },
        );
      }
      return runWithOptionalSentryChildSpan(
        name,
        NOOP_TRACE_SPAN,
        fn,
        attributes,
      );
    },
  );
};

/** Load tracing at ingress, annotating the invocation before its timing child. */
export const withInvocationTrace = async <T>(
  name: string,
  fn: (span: AppSpan) => Promise<T>,
  attributes?: Record<string, SpanAttr>,
): Promise<T> => {
  return traceContext.run([name], () =>
    withWasmMetrics(
      (metrics) => {
        withSynchronousManualTrace("wasm.request", (span, end) => {
          span.setAttributes({
            "wasm.call.count": metrics.calls,
            "wasm.call.failure_count": metrics.failures,
            "wasm.duration_sum_ms": Math.round(metrics.durationMs),
            "wasm.methods": [...metrics.methods]
              .map(([method, count]) => `${method}:${count}`)
              .join(" "),
            ...wasmMemorySnapshot(),
          });
          end();
        });
      },
      async () => {
        if (IS_CF)
          return enterInvocationSpan(await getCfTracing(), name, fn, {
            attributes,
            onError: recordSpanErrorDetails,
          });
        return fn(NOOP_TRACE_SPAN);
      },
    ),
  );
};

/** Run work under a span whose lifetime is explicitly ended by the caller. */
export const withManualTrace = async <T>(
  name: string,
  fn: (span: AppSpan, end: () => void) => Promise<T>,
  attributes?: Record<string, SpanAttr>,
): Promise<T> => {
  return traceContext.run(
    [...(traceContext.getStore() ?? []), name],
    async () => {
      if (IS_CF) {
        return enterManualSpan(await getCfTracing(), name, fn, {
          attributes,
          onError: recordSpanErrorDetails,
        });
      }
      return fn(NOOP_TRACE_SPAN, () => {});
    },
  );
};

/** Synchronous work uses the native runtime warmed by its enclosing span. */
const withSynchronousManualTrace = <T>(
  name: string,
  fn: (span: AppSpan, end: () => void) => T,
): T => {
  return traceContext.run([...(traceContext.getStore() ?? []), name], () => {
    const tracing = IS_CF ? cfTracing : undefined;
    if (!tracing) return fn(NOOP_TRACE_SPAN, () => {});
    return enterSynchronousManualSpan(tracing, name, fn);
  });
};

/**
 * Run a record of async thunks concurrently, each inside its own span named by
 * its key, and return a typed object of their results. The key is the single
 * source of truth — it's both the span name (a string literal, so it survives
 * minification, unlike `fn.name`) and the result accessor — so detector names
 * are never written twice.
 */
type TraceTaskResult = string | number | boolean | null | undefined | object;

export const traceAll = async <
  T extends Record<string, () => Promise<TraceTaskResult>>,
>(
  tasks: T,
): Promise<{ [K in keyof T]: Awaited<ReturnType<T[K]>> }> => {
  const entries = await Promise.all(
    Object.entries(tasks).map(
      async ([name, run]) => [name, await withTrace(name, run)] as const,
    ),
  );
  // SAFETY: Each entry is emitted from the same task key exactly once; only
  // Object.fromEntries erases that key-to-awaited-result correlation.
  return Object.fromEntries(entries) as {
    [K in keyof T]: Awaited<ReturnType<T[K]>>;
  };
};

/**
 * Concurrent sibling of {@link traceAll} with an explicit task limit, under
 * {@link mapConcurrently}'s fail-fast policy.
 *
 * The Problems lanes use this against the request-local five-connection pool:
 * four active tasks overlap remote Postgres latency while one connection stays
 * available for a task's own bounded hydration/count query.
 */
export const traceAllBounded = async <
  T extends Record<string, () => Promise<TraceTaskResult>>,
>(
  tasks: T,
  concurrency: number,
): Promise<{ [K in keyof T]: Awaited<ReturnType<T[K]>> }> => {
  const entries = await mapConcurrently(
    Object.entries(tasks),
    concurrency,
    async ([name, run]) => [name, await withTrace(name, run)] as const,
  );
  // SAFETY: Each entry is emitted from the same task key exactly once; only
  // Object.fromEntries erases that key-to-awaited-result correlation.
  return Object.fromEntries(entries) as {
    [K in keyof T]: Awaited<ReturnType<T[K]>>;
  };
};

// A Cloudflare ray id: hex, then an optional "-COLO" data-center suffix.
const CLOUDFLARE_RAY_ID = /^[\da-f]{8,32}(?:-[a-z]{3,4})?$/iu;

/**
 * The request's Cloudflare ray id, or undefined when the header is absent or
 * not ray-shaped. The private Worker binding forwards caller-supplied headers
 * without Cloudflare rewriting them, so a forged `cf-ray` must never reach an
 * error message or diagnostic.
 */
export const cloudflareRayId = (
  headers?: Pick<Headers, "get">,
): string | undefined => {
  const ray = headers?.get("cf-ray");
  return ray && CLOUDFLARE_RAY_ID.test(ray) ? ray : undefined;
};

/** Request correlation uses the Cloudflare ray recorded on the request span. */
export const getRequestId = (
  headers?: Pick<Headers, "get">,
): string | undefined => cloudflareRayId(headers);

/** Annotate the native active span when the caller has no span reference. */
export const annotateActiveSpan = (
  attributes: Record<string, SpanAttr>,
): AppSpan | undefined => {
  const active = IS_CF ? cfTracing?.getActiveSpan?.() : undefined;
  if (!active) return undefined;
  const span = wrapCfSpan(active);
  span.setAttributes(attributes);
  return span;
};

/** {@link annotateActiveSpan}, additionally marking the span as failed. */
export const annotateActiveSpanError = (
  attributes: Record<string, SpanAttr>,
  failure?: { message: string; exception?: unknown },
): void => {
  const span = annotateActiveSpan(attributes);
  if (!span) return;
  if (failure) {
    span.setError();
    span.recordException(failure.exception);
  }
};
