import * as Sentry from "@sentry/cloudflare";

import { SENTRY_DATA_COLLECTION } from "~/lib/sentry-data-collection";
import { CUBBY_SENTRY_DSN } from "~/lib/sentry-dsn";
import {
  resolveWorkerSentryEnvironment,
  workerSentryEnabled,
} from "~/lib/sentry-environment";
import { SENTRY_IGNORED_ERRORS } from "~/lib/sentry-noise";
import { getSourceRelease } from "~/server/cf-env";
import {
  isStructuredLogPayload,
  setLogObserver,
  type ObservedLogEntry,
} from "~/server/observability/log";
import { debugIdIntegration } from "~/server/observability/sentry-debug-id-integration";
import { prepareWorkerSentryEvent } from "~/server/observability/sentry-event";
import { resolveWorkerName } from "~/server/worker/worker-name";

/** Share of Worker requests, queue and cron events traced in Sentry. */
const WORKER_TRACE_SAMPLE_RATE = 0.05;

const MAX_LOG_ATTR_STRING = 1_000;

const flattenLogAttributes = (
  scope: string,
  fields: Record<string, unknown>,
): Record<string, string | number | boolean> => {
  const attrs: Record<string, string | number | boolean> = {
    "cubby.log.scope": scope,
  };
  for (const [key, value] of Object.entries(fields)) {
    if (value === undefined || value === null) continue;
    if (
      typeof value === "string" ||
      typeof value === "number" ||
      typeof value === "boolean"
    ) {
      attrs[key] =
        typeof value === "string" && value.length > MAX_LOG_ATTR_STRING
          ? `${value.slice(0, MAX_LOG_ATTR_STRING)}…`
          : value;
      continue;
    }
    if (key === "error" && typeof value === "object") {
      if ("name" in value && typeof value.name === "string")
        attrs["error.name"] = value.name;
      if ("message" in value && typeof value.message === "string")
        attrs["error.message"] = value.message.slice(0, MAX_LOG_ATTR_STRING);
      if ("code" in value && typeof value.code === "string")
        attrs["error.code"] = value.code;
      continue;
    }
    try {
      const encoded = JSON.stringify(value);
      if (encoded) {
        attrs[key] =
          encoded.length > MAX_LOG_ATTR_STRING
            ? `${encoded.slice(0, MAX_LOG_ATTR_STRING)}…`
            : encoded;
      }
    } catch {
      // SILENT: unserializable values are already handled by the console serializer.
    }
  }
  return attrs;
};

const forwardLogToSentry = (entry: ObservedLogEntry): void => {
  if (!Sentry.isEnabled()) return;
  const attrs = flattenLogAttributes(entry.scope, entry.fields);
  Sentry.addBreadcrumb({
    category: `log.${entry.scope}`,
    level: entry.level === "warn" ? "warning" : entry.level,
    message: entry.message,
    data: attrs,
  });
  if (entry.level === "warn") {
    Sentry.logger.warn(entry.text, attrs);
  } else if (entry.level === "error") {
    Sentry.logger.error(entry.text, attrs);
  }
};

/**
 * Connect structured Worker logs to Sentry: `debug`/`info` attach as
 * breadcrumbs on active scopes; `warn`/`error` also emit structured Sentry
 * Logs correlated with the active trace and user.
 */
export function registerWorkerSentryLogObserver(): void {
  setLogObserver(forwardLogToSentry);
}

/**
 * The one Sentry configuration of the Worker: its handlers (`cf-server.ts`)
 * and the purchase agent's Durable Object share it.
 */
export function workerSentryOptions(
  env: Env,
  extraTags?: Record<string, string>,
): Sentry.CloudflareOptions {
  return {
    dsn: CUBBY_SENTRY_DSN,
    // The e2e harness identity (see `tests/e2e/support/e2e-worker-runtime.ts`) must
    // never ship envelopes to the real DSN.
    enabled: workerSentryEnabled(env),
    dataCollection: SENTRY_DATA_COLLECTION,
    release: getSourceRelease(env).sentryRelease,
    // Covers queue/cron events without request URLs. Deployed previews retain
    // production reporting (NODE_ENV stays "production" there)
    // because they access the production database.
    environment: resolveWorkerSentryEnvironment(env),
    initialScope: {
      tags: {
        worker: resolveWorkerName(env),
        ...extraTags,
      },
    },
    integrations: (defaults) => [...defaults, debugIdIntegration()],
    // Drops failures another owner handles, groups database failures by root
    // cause and deploy-hashed frames by chunk name.
    beforeSend: prepareWorkerSentryEvent,
    // `consoleIntegration()` is enabled by default in SDK v11; drop its
    // duplicate breadcrumb for structured `createLogger` entries since
    // `registerWorkerSentryLogObserver` records a richer `log.<scope>` entry.
    beforeBreadcrumb(breadcrumb, hint) {
      if (
        breadcrumb.category === "console" &&
        Array.isArray(hint?.input) &&
        hint.input.length === 1 &&
        isStructuredLogPayload(hint.input[0])
      ) {
        return null;
      }
      return breadcrumb;
    },
    // Drop known-noise messages before send — free-plan quota hygiene.
    ignoreErrors: SENTRY_IGNORED_ERRORS,
    // Sample 5% of Worker traces. A sampled browser `sentry-trace` header
    // overrides a plain `tracesSampleRate`, so the sampler holds every trace,
    // inherited or not, to the same 5% quota. Error capture is unaffected.
    tracesSampler: () => WORKER_TRACE_SAMPLE_RATE,
  };
}
