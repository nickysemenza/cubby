import { AsyncLocalStorage } from "node:async_hooks";

import * as Sentry from "@sentry/tanstackstart-react";
import { z } from "zod";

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

export function reportServerError(
  error: unknown,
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
  if (!store) return captureError(error, context);
  const key = `${context.operation ?? ""}:${context.batchIndex ?? ""}`;
  const previous = store.get(error);
  if (previous?.has(key)) return previous.get(key);
  if (!context.operation && previous?.size)
    return previous.values().next().value;
  const eventId = captureError(error, context);
  const captures = previous ?? new Map<string, string | undefined>();
  captures.set(key, eventId);
  store.set(error, captures);
  return eventId;
}

const ZOD_ISSUE_MESSAGES = {
  custom: "Validation failed",
  invalid_element: "Invalid element",
  invalid_format: "Invalid format",
  invalid_key: "Invalid key",
  invalid_type: "Invalid type",
  invalid_union: "No matching schema",
  invalid_value: "Invalid value",
  not_multiple_of: "Invalid multiple",
  too_big: "Above the allowed maximum",
  too_small: "Below the allowed minimum",
  unrecognized_keys: "Unrecognized keys",
} satisfies Record<z.core.$ZodIssue["code"], string>;

function boundedLine(value: string, limit: number): string {
  const line = value.replace(/\s+/gu, " ").trim();
  const characters = Array.from(line);
  return characters.length > limit
    ? `${characters.slice(0, limit - 1).join("")}…`
    : line;
}

function issuePath(path: readonly PropertyKey[], normalizeIndices = false) {
  const formatted = path.reduce<string>((result, part) => {
    if (typeof part === "number") {
      return `${result}[${normalizeIndices ? "*" : part}]`;
    }
    return result ? `${result}.${String(part)}` : String(part);
  }, "");
  return formatted || "<root>";
}

function describeZodError(error: z.ZodError, context: ReportContext) {
  // Default and custom messages can both contain input values.
  const issues = error.issues.slice(0, 10).map(({ path, code }) => ({
    path: boundedLine(issuePath(path), 120),
    code,
    message: ZOD_ISSUE_MESSAGES[code],
  }));
  const first = issues[0];
  const location = boundedLine(
    [context.operation, context.stage].filter(Boolean).join(" · "),
    96,
  );
  const more = error.issues.length - 1;
  const message = `${location ? `(${location}) ` : ""}${first?.path ?? "<root>"}: ${first?.message ?? "Validation failed"}${more > 0 ? ` (+${more} more)` : ""}`;
  const capturedError = new Error(message, { cause: error });
  capturedError.name = "ZodError";
  capturedError.stack = error.stack;
  return {
    error: capturedError,
    issues,
    fingerprint: [
      "zod-error",
      context.operation ?? "unknown",
      context.stage ?? "unknown",
      boundedLine(issuePath(error.issues[0]?.path ?? [], true), 120),
    ],
  };
}

function captureError(
  error: unknown,
  context: ReportContext,
): string | undefined {
  // Telemetry must never replace the original failure.
  try {
    const capture = reports.getStore()?.capture ?? Sentry.captureException;
    const zod =
      error instanceof z.ZodError
        ? describeZodError(error, context)
        : undefined;
    const capturedError = zod ? zod.error : error;
    const captureContext = {
      tags: {
        request_id:
          context.requestId ?? reports.getStore()?.headers?.get("cf-ray"),
        operation: context.operation,
        stage: context.stage,
        ...(context.retryExhausted && { [RETRY_EXHAUSTED_TAG]: "true" }),
      },
      extra: {
        batchIndex: context.batchIndex,
        ...(zod && { zodIssues: zod.issues }),
      },
      ...(zod && { fingerprint: zod.fingerprint }),
    };
    const send = () => capture(capturedError, captureContext);
    const eventId =
      zod && capture === Sentry.captureException
        ? Sentry.withScope((scope) => {
            // LinkedErrors serializes the cause before event processors run.
            scope.addEventProcessor((event, hint) => {
              if (
                hint.originalException === capturedError &&
                event.exception?.values
              ) {
                event.exception.values = event.exception.values.filter(
                  (exception) => exception.mechanism?.parent_id === undefined,
                );
              }
              return event;
            });
            return send();
          })
        : send();
    // An injected capture (tests) reports its own id; the SDK's needs proof.
    return capture !== Sentry.captureException || sentrySends(capturedError)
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
function sentrySends(error: unknown): boolean {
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
