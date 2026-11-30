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
  redactQueryString,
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

function redactUrl(url: string): string {
  // Split off the query string manually — the URL may be relative (no origin),
  // which `new URL(url)` would reject. Fragment is preserved after redaction.
  const hashIdx = url.indexOf("#");
  const fragment = hashIdx >= 0 ? url.slice(hashIdx) : "";
  const withoutFragment = hashIdx >= 0 ? url.slice(0, hashIdx) : url;

  const queryIdx = withoutFragment.indexOf("?");
  if (queryIdx < 0) return `${redactPath(withoutFragment)}${fragment}`;

  const rawPath = withoutFragment.slice(0, queryIdx);
  const path = redactPath(rawPath);
  const query = withoutFragment.slice(queryIdx + 1);

  // The raw path, not its template, identifies an OAuth callback.
  const scrubbed = redactQueryString(query, rawPath);
  return scrubbed ? `${path}?${scrubbed}${fragment}` : `${path}${fragment}`;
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

  const rawPath = request.url?.split(/[?#]/u, 1)[0];
  if (request.url !== undefined) {
    event.environment = sentryEnvironment(request.url, event.environment);
    request.url = redactUrl(request.url);
  }

  const queryString = z.string().safeParse(request.query_string);
  if (queryString.success) {
    request.query_string = redactQueryString(queryString.data, rawPath);
  }

  return event;
}
