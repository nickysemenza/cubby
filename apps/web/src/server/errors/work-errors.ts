import { AsyncLocalStorage } from "node:async_hooks";

import type { ExecutionWaitReason } from "@cubby/schemas/execution";

const workContextStore = new AsyncLocalStorage<boolean>();

/** True while executing inside a background job page (defer contended cache lookups instead of polling). */
export const inWorkContext = (): boolean =>
  workContextStore.getStore() === true;

/** Run `work` marked as a background job page. */
export const withWorkContext = <T>(work: () => Promise<T>): Promise<T> =>
  workContextStore.run(true, work);

/** Fresh evidence or eligibility is required; retire the stale target without spending attempts. */
export class WorkEvidenceObsoleteError extends Error {}

/** Pure control signals shared with providers without importing the database runtime. */
export class WorkPausedError extends Error {}
/** A page may retry this target alone after rolling back its shared publication. */
export class WorkTargetError extends Error {}
/** Retryable external failure governed by the claim's transient backoff. */
export class WorkRetryableError extends Error {}
/**
 * Deferral error carrying an explicit resume timestamp and wait reason
 * (e.g. funding window, provider rate limit, or parked configuration/rendition wait).
 */
export class WorkDeferredError extends Error {
  constructor(
    message: string,
    readonly until: Date,
    readonly reason: ExecutionWaitReason,
    /** A parked probe has no retry clock. The owning writer or daytime check releases it. */
    readonly probe?: "configuration" | "rendition",
  ) {
    super(message);
  }
}
/** A mail classification job waits on publication of its exact retained Email. */
export class WorkRetainedOriginalPendingError extends WorkDeferredError {
  constructor() {
    super(
      "Waiting for the matching classification original to be retained.",
      new Date(0),
      "provider_capacity",
    );
  }
}
export class WorkSupersededError extends Error {
  constructor() {
    super("Work claim is obsolete");
  }
}

/**
 * Rejections of the request's own content (malformed, too large, an
 * unsupported or unreadable attachment such as a password-protected PDF).
 */
export const REJECTED_CONTENT = new Set([400, 413, 415, 422]);

/** The host can park without turning publication into a provider retry. */
export class HostedAnswerPublicationWait extends Error {
  constructor(readonly until: Date) {
    super("Waiting to publish the retained model response.");
  }
}
