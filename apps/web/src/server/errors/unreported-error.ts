import { ExternalFetchError } from "@cubby/shared/external-fetch";

import { findErrorCause } from "~/lib/error-diagnostics";
import {
  WorkDeferredError,
  WorkRetryableError,
  WorkSupersededError,
} from "~/server/kernel/work-errors";

import { isExpectedAppError } from "./app-error";

/**
 * Why a server failure stays out of Sentry. Each has an owner that already
 * handles it: the caller fixes a refusal, a retry ladder replays retryable
 * and deferred work, a newer claim owns superseded work, and an external
 * site's refusal is that site's behaviour.
 */
export type UnreportedReason =
  | "refusal"
  | "cancelled"
  | "retryable"
  | "deferred"
  | "superseded"
  | "external";

/** External fetch failures caused by the URL or the site, not by Cubby. */
const EXTERNAL_FETCH_CODES: ReadonlySet<ExternalFetchError["code"]> = new Set([
  "invalid-url",
  "blocked-url",
  "upstream-refused",
]);

// Names survive a second bundle copy of a class, where `instanceof` does not.
const RETRYABLE_NAMES = new Set([
  "HouseholdWriteBusyError",
  "QueuedHouseholdGateBusyError",
]);

const is =
  (test: (error: Error) => boolean) =>
  (value: unknown): value is Error =>
    value instanceof Error && test(value);

/** Classes that retry outrank the refusal a public adapter wrapped them in. */
const CONTROL: readonly [
  UnreportedReason,
  (value: unknown) => value is Error,
][] = [
  [
    "retryable",
    is(
      (error) =>
        error instanceof WorkRetryableError || RETRYABLE_NAMES.has(error.name),
    ),
  ],
  ["deferred", is((error) => error instanceof WorkDeferredError)],
  [
    "superseded",
    is(
      (error) =>
        error instanceof WorkSupersededError ||
        error.name === "ClaimLapsedError",
    ),
  ],
  [
    "external",
    is(
      (error) =>
        error instanceof ExternalFetchError &&
        EXTERNAL_FETCH_CODES.has(error.code),
    ),
  ],
];

/** Null when the failure is Cubby's own and belongs in Sentry. */
export function unreportedReason(error: unknown): UnreportedReason | null {
  if (
    error instanceof Error &&
    (error.name === "AbortError" || error.name === "CancelledError")
  )
    return "cancelled";
  for (const [reason, matches] of CONTROL)
    if (findErrorCause(error, matches)) return reason;
  return isExpectedAppError(error) ? "refusal" : null;
}

/** Sentry tag a caller sets when the retry owner gave up. */
export const RETRY_EXHAUSTED_TAG = "retry_exhausted";

/** Retries that ran out are failures again; the rest wait on their owner. */
export const reportsWhenExhausted = (reason: UnreportedReason): boolean =>
  reason === "retryable" || reason === "deferred";
