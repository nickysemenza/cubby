// Defensive Sentry PII scrubbing shared by the client (router.tsx) and Workers
// server (cf-server.ts) inits.
//
// Sentry defaults to no PII, but callers can still attach request data manually.
// `event.request.url` and `event.request.query_string` are the two places the
// SDK serializes the request URL; credential query values, including OAuth
// callback `code`/`state`, are redacted by the shared scrubber's
// `redactQueryString`. The calendar feed puts its credential
// in the *path*, so paths are reduced to route templates too. Exception and
// event messages go through `scrubErrorMessage`, which keeps the rest of the
// raw diagnostic.

import {
  isCredentialQueryName,
  isOAuthQuery,
  queryNames,
  queryStringNames,
  redactQueryString,
  redactUrlQueryParts,
  splitUrl,
  scrubErrorMessage,
} from "@cubby/worker-tracing/scrub-error-message";
import { z } from "zod";

import { httpRouteTemplate } from "./http-route-template";
import { sentryEnvironment } from "./sentry-environment";

function redactPath(path: string): string {
  try {
    const parsed = new URL(path, "https://sentry-scrub.invalid");
    const template = httpRouteTemplate(parsed.pathname);
    return path.startsWith("/") ? template : `${parsed.origin}${template}`;
  } catch {
    return "/:unmatched";
  }
}

function redactUrl(url: string, contextNames: ReadonlySet<string>): string {
  // The URL may be relative (no origin), which `new URL(url)` would reject. The
  // raw path, not its template, identifies an OAuth callback; an implicit flow
  // returns its parameters in the fragment, while an ordinary anchor stays.
  const { path, query, fragment } = redactUrlQueryParts(url, contextNames);
  return `${redactPath(path)}${query ? `?${query}` : ""}${fragment === undefined ? "" : `#${fragment}`}`;
}

/** Sentry's request `query_string` may be a string, an object or key/value pairs. */
const queryPairs = z.union([
  z.record(z.string(), z.string()),
  z.array(z.tuple([z.string(), z.string()])),
]);

function pairEntries(query: z.infer<typeof queryPairs>) {
  return Array.isArray(query) ? query : Object.entries(query);
}

function redactQueryPairs(
  query: z.infer<typeof queryPairs>,
  path: string | undefined,
  names: ReadonlySet<string>,
) {
  const entries = pairEntries(query);
  const oauth = isOAuthQuery(names, path);
  const redacted = entries.map(([name, value]): [string, string] => [
    name,
    isCredentialQueryName(name, oauth) ? "[REDACTED]" : value,
  ]);
  return Array.isArray(query) ? redacted : Object.fromEntries(redacted);
}

/**
 * Sentry `beforeSend` hook: redact sensitive query-param values from the
 * request URL / query_string attached to an event, and credential values from
 * its exception and message text. Returns the mutated event
 * (Sentry passes the event by reference; we return it as the SDK contract
 * expects). Typed loosely (`event: T`) so it works for both the browser and
 * Cloudflare SDK event shapes without importing SDK-specific types here.
 */
export function scrubSentryEvent<
  T extends {
    environment?: string;
    request?: { url?: string; query_string?: unknown };
    message?: string;
    exception?: { values?: { value?: string }[] };
  },
>(event: T): T {
  if (event.message !== undefined)
    event.message = scrubErrorMessage(event.message);
  for (const exception of event.exception?.values ?? []) {
    if (exception.value !== undefined)
      exception.value = scrubErrorMessage(exception.value);
  }

  const request = event.request;
  if (!request) return event;

  // Both request fields describe one request, so their names classify together.
  const url = request.url === undefined ? undefined : splitUrl(request.url);
  const queryString = z.string().safeParse(request.query_string);
  const pairs = queryPairs.safeParse(request.query_string);
  const names = new Set([
    ...(url?.query === undefined ? [] : queryStringNames(url.query)),
    ...(queryString.success ? queryStringNames(queryString.data) : []),
    ...(pairs.success
      ? queryNames(pairEntries(pairs.data).map(([name]) => name))
      : []),
  ]);
  if (request.url !== undefined) {
    event.environment = sentryEnvironment(request.url, event.environment);
    request.url = redactUrl(request.url, names);
  }
  if (queryString.success)
    request.query_string = redactQueryString(
      queryString.data,
      url?.path,
      names,
    );
  else if (pairs.success)
    request.query_string = redactQueryPairs(pairs.data, url?.path, names);

  return event;
}

const HTTP_SPAN_NAME = /^([A-Z]+)\s+(\/\S*|https?:\/\/\S+)(.*)$/u;

const readSpanAttrString = (value: unknown): string | undefined => {
  if (typeof value === "string") return value;
  if (
    value &&
    typeof value === "object" &&
    "value" in value &&
    typeof value.value === "string"
  ) {
    return value.value;
  }
  return undefined;
};

const writeSpanAttrString = (
  attrs: Record<string, unknown>,
  key: string,
  next: string,
): void => {
  const existing = attrs[key];
  if (
    existing &&
    typeof existing === "object" &&
    "value" in existing &&
    typeof existing.value === "string"
  ) {
    attrs[key] = { ...existing, value: next };
  } else {
    attrs[key] = next;
  }
};

function scrubSpanName(
  name: string,
  contextNames: ReadonlySet<string>,
): string {
  const match = HTTP_SPAN_NAME.exec(name);
  if (match) {
    const [, method, target, suffix] = match;
    if (method && target) {
      const scrubbedTarget = redactUrl(target, contextNames);
      const scrubbedSuffix = suffix ? scrubErrorMessage(suffix) : "";
      return `${method} ${scrubbedTarget}${scrubbedSuffix}`;
    }
  }
  return scrubErrorMessage(name);
}

/**
 * Sentry v11 `beforeSendSpan` hook for streamed spans: redacts OAuth
 * `code`/`state`, credential query params, and calendar feed path tokens from
 * span names and URL/query attributes while preserving ordinary query params.
 */
export function scrubSentrySpan<
  T extends {
    name?: string;
    attributes?: Record<string, unknown>;
  },
>(span: T): T {
  const attrs = span.attributes;
  const fullUrl = attrs
    ? (readSpanAttrString(attrs["url.full"]) ??
      readSpanAttrString(attrs["http.url"]))
    : undefined;
  const target = attrs ? readSpanAttrString(attrs["http.target"]) : undefined;
  const urlPath = attrs ? readSpanAttrString(attrs["url.path"]) : undefined;
  const urlQuery = attrs
    ? (readSpanAttrString(attrs["url.query"]) ??
      readSpanAttrString(attrs["http.query"]))
    : undefined;

  const parsedFull = fullUrl !== undefined ? splitUrl(fullUrl) : undefined;
  const parsedTarget = target !== undefined ? splitUrl(target) : undefined;
  const rawPath = urlPath ?? parsedFull?.path ?? parsedTarget?.path;

  const contextNames = new Set<string>([
    ...(parsedFull?.query !== undefined
      ? queryStringNames(parsedFull.query)
      : []),
    ...(parsedTarget?.query !== undefined
      ? queryStringNames(parsedTarget.query)
      : []),
    ...(urlQuery !== undefined ? queryStringNames(urlQuery) : []),
  ]);

  if (span.name !== undefined) {
    span.name = scrubSpanName(span.name, contextNames);
  }
  if (!attrs) return span;

  for (const key of ["url.full", "http.url", "http.target"] as const) {
    const raw = readSpanAttrString(attrs[key]);
    if (raw !== undefined) {
      writeSpanAttrString(attrs, key, redactUrl(raw, contextNames));
    }
  }
  if (urlPath !== undefined) {
    writeSpanAttrString(attrs, "url.path", redactPath(urlPath));
  }
  for (const key of ["url.query", "http.query"] as const) {
    const raw = readSpanAttrString(attrs[key]);
    if (raw !== undefined) {
      writeSpanAttrString(
        attrs,
        key,
        redactQueryString(raw, rawPath, contextNames),
      );
    }
  }
  const segmentName = readSpanAttrString(attrs["sentry.segment.name"]);
  if (segmentName !== undefined) {
    writeSpanAttrString(
      attrs,
      "sentry.segment.name",
      scrubSpanName(segmentName, contextNames),
    );
  }
  for (const key of ["error.message", "exception.message"] as const) {
    const raw = readSpanAttrString(attrs[key]);
    if (raw !== undefined) {
      writeSpanAttrString(attrs, key, scrubErrorMessage(raw));
    }
  }

  return span;
}
