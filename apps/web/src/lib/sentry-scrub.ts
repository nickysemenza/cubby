// Defensive Sentry PII scrubbing shared by the client (router.tsx) and Workers
// server (cf-server.ts) inits.
//
// Sentry defaults to no PII, but callers can still attach request data manually.
// `event.request.url` and `event.request.query_string` are the two places the
// SDK serializes the request URL; credential query values are redacted with the
// shared `scrubErrorMessage` vocabulary. The calendar feed puts its credential
// in the *path*, so paths are reduced to route templates too. Exception and
// event messages go through `scrubErrorMessage`, which keeps the rest of the
// raw diagnostic.

import {
  isCredentialQueryParameter,
  scrubErrorMessage,
} from "@cubby/worker-tracing/scrub-error-message";
import { z } from "zod";

import { httpRouteTemplate } from "./http-route-template";
import { sentryEnvironment } from "./sentry-environment";

const REDACTED = "[REDACTED]";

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

  const path = redactPath(withoutFragment.slice(0, queryIdx));
  const query = withoutFragment.slice(queryIdx + 1);

  const scrubbed = redactQueryString(query);
  return scrubbed ? `${path}?${scrubbed}${fragment}` : `${path}${fragment}`;
}

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function redactQueryString(query: string): string {
  return query
    .split("&")
    .map((pair) => {
      const eqIdx = pair.indexOf("=");
      const rawName = eqIdx >= 0 ? pair.slice(0, eqIdx) : pair;
      // A malformed %-sequence in a param name must not throw out of
      // beforeSend — that would drop the whole event. Sensitive names are
      // plain ASCII, so the undecoded fallback still matches them.
      if (isCredentialQueryParameter(safeDecode(rawName))) {
        return `${rawName}=${REDACTED}`;
      }
      return pair;
    })
    .join("&");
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

  if (request.url !== undefined) {
    event.environment = sentryEnvironment(request.url, event.environment);
    request.url = redactUrl(request.url);
  }

  const queryString = z.string().safeParse(request.query_string);
  if (queryString.success) {
    request.query_string = redactQueryString(queryString.data);
  }

  return event;
}
