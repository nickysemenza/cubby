// The Worker's Sentry `beforeSend`: one place that decides what reaches
// Sentry and how it groups, for `reportServerError` and direct
// `Sentry.captureException` calls (queue consumers, Durable Objects) alike.

import { normalizeSentryFrames } from "~/lib/sentry-frames";
import { databaseFailureClass } from "~/server/errors/db-errors";
import {
  RETRY_EXHAUSTED_TAG,
  reportsWhenExhausted,
  unreportedReason,
} from "~/server/errors/unreported-error";
import { getLogContext } from "~/server/observability/log";
import { databaseTraceCaller } from "~/server/observability/tracing";

type WorkerSentryEvent = Parameters<typeof normalizeSentryFrames>[0] & {
  fingerprint?: string[];
  tags?: Record<string, unknown>;
};

const CONTEXT_TAG_MAP = [
  ["worker", "worker"],
  ["requestId", "request_id"],
  ["operation", "operation"],
  ["workload", "workload"],
  ["route", "route"],
  ["jobKind", "job_kind"],
  ["forwardId", "forward_id"],
  ["queue", "queue"],
  ["cron", "cron"],
] as const;

const nonEmptyString = (value: unknown): string | undefined =>
  typeof value === "string" && value.length > 0 ? value : undefined;

function enrichTagsFromLogContext(
  tags: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  const context = getLogContext();
  if (!context) return tags;
  const added: Record<string, string> = {};
  let changed = false;
  for (const [contextKey, tagKey] of CONTEXT_TAG_MAP) {
    if (tags?.[tagKey] !== undefined || added[tagKey] !== undefined) continue;
    const value = nonEmptyString(context[contextKey]);
    if (!value) continue;
    added[tagKey] = value;
    changed = true;
  }
  return changed ? { ...tags, ...added } : tags;
}

function databaseFailureOwner(
  tags: Record<string, unknown> | undefined,
): string {
  const operation = nonEmptyString(tags?.operation);
  if (operation) return operation;
  const jobKind = nonEmptyString(tags?.job_kind);
  if (jobKind) return `job:${jobKind}`;
  const traceCaller = nonEmptyString(databaseTraceCaller());
  if (traceCaller) return traceCaller;
  const route = nonEmptyString(tags?.route);
  if (route) return route;
  const workload = nonEmptyString(tags?.workload);
  if (workload) return workload;
  return "unscoped";
}

/**
 * Drop failures another owner handles, enrich tags from ambient async log
 * context, then group database failures by root cause and owner: Drizzle
 * titles carry the SQL text, so falling back to `{{ default }}` would open an
 * issue per statement during a lock-wait or lost-connection incident.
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
  event.tags = enrichTagsFromLogContext(event.tags);
  const failure = databaseFailureClass(error);
  if (failure) {
    const owner = databaseFailureOwner(event.tags);
    event.fingerprint = ["db", failure, owner];
    event.tags = { ...event.tags, "db.failure": failure };
  }
  return event;
}
