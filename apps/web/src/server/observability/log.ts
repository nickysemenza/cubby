/**
 * A minimal structured logger: a level, a scope that prefixes the message, and
 * a flat JSON object passed as the sole `console` argument (which
 * Workers Logs extracts into indexed fields). It exists so a service
 * client states `logger.warn("lookup failed", { upc, status })` once instead
 * of hand-formatting `[Scope] ...` strings at every site.
 *
 * Native Error diagnostics are made JSON-visible before they reach the sink.
 */

import * as asyncHooks from "node:async_hooks";

import { originalLoggedError, serializeLogFields } from "./log-diagnostics";

export { originalLoggedError } from "./log-diagnostics";

type LogLevel = "debug" | "info" | "warn" | "error";

// Free-form diagnostic fields are consumed only by the serialization sink.
export type LogFields = Record<string, unknown>;
type LogSink = Pick<Console, LogLevel>;

export interface ObservedLogEntry {
  readonly level: LogLevel;
  readonly scope: string;
  readonly message: string;
  readonly text: string;
  readonly fields: LogFields;
  readonly rawError?: Error;
}

export type LogObserver = (entry: ObservedLogEntry) => void;

export interface Logger {
  debug(message: string, fields?: LogFields): void;
  info(message: string, fields?: LogFields): void;
  warn(message: string, fields?: LogFields): void;
  error(message: string, fields?: LogFields): void;
  /** A logger whose every entry also carries `fields`. */
  child(fields: LogFields): Logger;
}

interface LogContextStore {
  run<R>(fields: LogFields, fn: () => R): R;
  getStore(): LogFields | undefined;
}

const logContextStore: LogContextStore =
  typeof window === "undefined" &&
  typeof asyncHooks.AsyncLocalStorage === "function"
    ? new asyncHooks.AsyncLocalStorage<LogFields>()
    : { run: (_fields, fn) => fn(), getStore: () => undefined };

const compactFields = (fields: LogFields): LogFields => {
  const result: LogFields = {};
  for (const [key, value] of Object.entries(fields)) {
    if (value !== undefined) result[key] = value;
  }
  return result;
};

/**
 * Run `fn` with implicit structured log fields bound to the current async
 * context. Nested calls inherit parent fields and override colliding keys
 * without mutating sibling scopes.
 */
export function withLogContext<T>(fields: LogFields, fn: () => T): T {
  const merged = { ...logContextStore.getStore(), ...compactFields(fields) };
  return logContextStore.run(merged, fn);
}

/**
 * Enrich the active {@link withLogContext} scope in place (for example, once
 * authentication resolves `userId` mid-request). No-op outside a context.
 */
export function setLogContext(fields: LogFields): void {
  const store = logContextStore.getStore();
  if (!store) return;
  Object.assign(store, compactFields(fields));
}

/** Read the active implicit log context, if any. */
export function getLogContext(): Readonly<LogFields> | undefined {
  return logContextStore.getStore();
}

let logObserver: LogObserver | null = null;
let notifyingObserver = false;
const structuredLogPayloads = new WeakSet<object>();

/** True when `value` is the structured object emitted to `console` by `createLogger`. */
export function isStructuredLogPayload(value: unknown): boolean {
  return (
    typeof value === "object" &&
    value !== null &&
    structuredLogPayloads.has(value)
  );
}

/**
 * Register a process-wide observer called after every structured log write
 * (used to forward logs to Sentry breadcrumbs and Sentry Logs). Passing `null`
 * clears the observer.
 */
export function setLogObserver(observer: LogObserver | null): void {
  logObserver = observer;
}

const findRawError = (fields: LogFields): Error | undefined => {
  const direct = originalLoggedError(fields.error);
  if (direct) return direct;
  for (const value of Object.values(fields)) {
    const candidate = originalLoggedError(value);
    if (candidate) return candidate;
  }
  return undefined;
};

const emit = (
  sink: LogSink,
  scope: string,
  bound: LogFields,
  level: LogLevel,
  message: string,
  fields: LogFields | undefined,
  inheritContext: boolean,
) => {
  const contextFields = inheritContext ? logContextStore.getStore() : undefined;
  const merged: LogFields = {
    ...contextFields,
    ...bound,
    ...fields,
  };
  const text = `[${scope}] ${message}`;
  const serialized = serializeLogFields(merged);
  const payload = { ...serialized, message: text, scope, level };
  structuredLogPayloads.add(payload);
  sink[level](payload);

  if (logObserver && !notifyingObserver) {
    notifyingObserver = true;
    try {
      logObserver({
        level,
        scope,
        message,
        text,
        fields: serialized,
        rawError: findRawError(merged),
      });
    } catch {
      // SILENT: Telemetry observers must never interrupt application logging.
    } finally {
      notifyingObserver = false;
    }
  }
};

export interface CreateLoggerOptions {
  /** Merge implicit `withLogContext` fields into emitted records (default `true`). */
  inheritContext?: boolean;
}

/** `sink` defaults to the global `console`, read at call time so tests can spy. */
export function createLogger(
  scope: string,
  bound: LogFields = {},
  sink?: LogSink,
  options?: CreateLoggerOptions,
): Logger {
  const inheritContext = options?.inheritContext ?? true;
  const target = () => sink ?? console;
  const log =
    (level: LogLevel) =>
    (message: string, fields?: LogFields): void =>
      emit(target(), scope, bound, level, message, fields, inheritContext);
  return {
    debug: log("debug"),
    info: log("info"),
    warn: log("warn"),
    error: log("error"),
    child: (fields) =>
      createLogger(scope, { ...bound, ...fields }, sink, { inheritContext }),
  };
}
