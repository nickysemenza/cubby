import { SENTRY_DATA_COLLECTION } from "@cubby/worker-tracing/sentry-data-collection";
import { CUBBY_SENTRY_DSN } from "@cubby/worker-tracing/sentry-dsn";
import type * as Sentry from "@sentry/cloudflare";

import {
  resolveWorkerSentryEnvironment,
  workerSentryEnabled,
} from "~/lib/sentry-environment";
import { SENTRY_IGNORED_ERRORS } from "~/lib/sentry-noise";
import { getSourceRelease } from "~/server/cf-env";
import { prepareWorkerSentryEvent } from "~/server/observability/sentry-event";

/** Share of Worker requests, queue and cron events traced in Sentry. */
const WORKER_TRACE_SAMPLE_RATE = 0.05;

/**
 * The one Sentry configuration of the Worker: its handlers (`cf-server.ts`)
 * and the purchase agent's Durable Object share it.
 */
export function workerSentryOptions(env: Env): Sentry.CloudflareOptions {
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
    // Drops failures another owner handles, groups database failures by root
    // cause and deploy-hashed frames by chunk name, then scrubs request data.
    beforeSend: prepareWorkerSentryEvent,
    // Drop known-noise messages before send — free-plan quota hygiene.
    ignoreErrors: SENTRY_IGNORED_ERRORS,
    // Sample 5% of Worker traces. A sampled browser `sentry-trace` header
    // overrides a plain `tracesSampleRate`, so the sampler holds every trace,
    // inherited or not, to the same 5% quota. Error capture is unaffected.
    tracesSampler: () => WORKER_TRACE_SAMPLE_RATE,
  };
}
