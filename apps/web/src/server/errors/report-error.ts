import { AsyncLocalStorage } from "node:async_hooks";

import * as Sentry from "@sentry/tanstackstart-react";

import {
  RETRY_EXHAUSTED_TAG,
  reportsWhenExhausted,
  unreportedReason,
} from "./unreported-error";

type ErrorReports = {
  events: Map<unknown, Map<string, string | undefined>>;
  headers?: Headers;
  capture: typeof Sentry.captureException;
};
const reports = new AsyncLocalStorage<ErrorReports>();

/** Reuse one request scope through nested adapters and asynchronous stream work. */
export function withErrorReporting<T>(
  run: () => T,
  headers?: Headers,
  capture = Sentry.captureException,
): T {
  return reports.getStore()
    ? run()
    : reports.run({ events: new Map(), headers, capture }, run);
}

type ReportContext = {
  operation?: string;
  requestId?: string;
  stage?: string;
  batchIndex?: number;
  /** The retry owner gave up: report a retryable or deferred failure. */
  retryExhausted?: boolean;
};

export function reportServerError<TError>(
  error: TError,
  context: ReportContext = {},
): string | undefined {
  const unreported = unreportedReason(error);
  if (
    unreported &&
    !(context.retryExhausted && reportsWhenExhausted(unreported))
  ) {
    // A breadcrumb keeps the refusal beside any later error in this scope.
    Sentry.addBreadcrumb({
      category: `server.${unreported}`,
      level: "info",
      message: error instanceof Error ? error.message : String(error),
      data: { operation: context.operation, stage: context.stage },
    });
    return undefined;
  }
  const store = reports.getStore()?.events;
  const key = `${context.operation ?? ""}:${context.batchIndex ?? ""}`;
  const previous = store?.get(error);
  if (previous?.has(key)) return previous.get(key);
  if (!context.operation && previous?.size)
    return previous.values().next().value;
  const eventId = captureError(error, context);
  const captures = previous ?? new Map<string, string | undefined>();
  captures.set(key, eventId);
  store?.set(error, captures);
  return eventId;
}

function captureError<TError>(
  error: TError,
  context: ReportContext,
): string | undefined {
  // Telemetry must never replace the original failure.
  try {
    const capture = reports.getStore()?.capture ?? Sentry.captureException;
    const eventId = capture(error, {
      tags: {
        request_id:
          context.requestId ?? reports.getStore()?.headers?.get("cf-ray"),
        operation: context.operation,
        stage: context.stage,
        ...(context.retryExhausted && { [RETRY_EXHAUSTED_TAG]: "true" }),
      },
      extra: { batchIndex: context.batchIndex },
    });
    // An injected capture (tests) reports its own id; the SDK's needs proof.
    return capture !== Sentry.captureException || sentrySends(error)
      ? eventId
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Whether the installed Sentry client sends this error. `captureException`
 * returns an id with no client, when disabled, and before `ignoreErrors`
 * drops the event; a reference nobody can search is worse than none.
 * `beforeSend` drops only what `unreportedReason` already kept out above,
 * and error sampling is unknowable per event, so a client sampling errors
 * gives no id.
 *
 * This rules out only the deterministic drops. Dedupe of an identical
 * consecutive error and transport rate limiting still drop an event after
 * its id is returned, so the id is best-effort: a deduped error's id finds
 * nothing, though its identical predecessor's event is in Sentry.
 */
function sentrySends<TError>(error: TError): boolean {
  const options = Sentry.getClient()?.getOptions();
  if (!options?.dsn || options.enabled === false) return false;
  if (options.sampleRate !== undefined && options.sampleRate < 1) return false;
  // EventFilters matches both the bare message and `Name: message`.
  const messages =
    error instanceof Error
      ? [error.message, `${error.name}: ${error.message}`]
      : [String(error)];
  return !(options.ignoreErrors ?? []).some((pattern) =>
    messages.some((message) =>
      pattern instanceof RegExp
        ? pattern.test(message)
        : message.includes(pattern),
    ),
  );
}

export const errorReportingHeaders = (): Headers | undefined =>
  reports.getStore()?.headers;
