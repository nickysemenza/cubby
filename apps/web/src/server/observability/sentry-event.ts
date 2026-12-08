// The Worker's Sentry `beforeSend`: one place that decides what reaches
// Sentry and how it groups, for `reportServerError` and direct
// `Sentry.captureException` calls (queue consumers, Durable Objects) alike.

import { normalizeSentryFrames } from "~/lib/sentry-frames";
import { scrubSentryEvent } from "~/lib/sentry-scrub";
import { databaseFailureClass } from "~/server/errors/db-errors";
import {
  RETRY_EXHAUSTED_TAG,
  reportsWhenExhausted,
  unreportedReason,
} from "~/server/errors/unreported-error";

type WorkerSentryEvent = Parameters<typeof scrubSentryEvent>[0] &
  Parameters<typeof normalizeSentryFrames>[0] & {
    fingerprint?: string[];
    tags?: Record<string, unknown>;
  };

/**
 * Drop failures another owner handles, then group database failures by root
 * cause: Drizzle titles carry the SQL text, so one lock-wait or lost
 * connection incident otherwise opens an issue per statement. The operation
 * names the owner; without one, Sentry's default stack grouping does.
 */
export function prepareWorkerSentryEvent<T extends WorkerSentryEvent>(
  event: T,
  hint: { originalException?: unknown },
): T | null {
  const error = hint.originalException;
  const unreported = unreportedReason(error);
  if (
    unreported &&
    !(
      event.tags?.[RETRY_EXHAUSTED_TAG] === "true" &&
      reportsWhenExhausted(unreported)
    )
  )
    return null;
  normalizeSentryFrames(event);
  const failure = databaseFailureClass(error);
  if (failure) {
    const operation = event.tags?.operation;
    event.fingerprint = [
      "db",
      failure,
      typeof operation === "string" && operation ? operation : "{{ default }}",
    ];
    event.tags = { ...event.tags, "db.failure": failure };
  }
  return scrubSentryEvent(event);
}
