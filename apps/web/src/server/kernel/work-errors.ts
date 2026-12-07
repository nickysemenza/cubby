import type { ExecutionWaitReason } from "@cubby/schemas/execution";

/** Fresh evidence or eligibility is required; retire the stale target without spending attempts. */
export class WorkEvidenceObsoleteError extends Error {}

/** Pure control signals shared with providers without importing the database runtime. */
export class WorkPausedError extends Error {}
/** A page may retry this target alone after rolling back its shared publication. */
export class WorkTargetError extends Error {}
/** Retryable external failure governed by the claim's transient backoff. */
export class WorkRetryableError extends Error {}
/**
 * Wake owners
 *
 * | Class | Producers | Release |
 * | --- | --- | --- |
 * | Deadline | Funded Ask, agent turn, semantic embedding, image description, AI egress, Run funding | Budget reset or recorded funding time |
 * | Deadline | Gmail throttling, provider retry-after, live Ask or claim | Provider reset or ownership expiry |
 * | Deadline | Device opportunity, published result alert, scheduled calendar refresh | Opportunity expiry, delivery deadline or calendar alarm |
 * | Bounded retry | Transient Pass, Ask, scope or coordinator failure | Claim attempt ladder |
 * | Bounded retry | Household gate, partition, cached response producer, mailbox owner, fields conflict, history row, Run progress | Active holder or growing contention delay |
 * | Bounded retry | Freshness replay and empty queue delivery | Four deliveries before daylight recovery |
 * | Parked probe | Controlled mailbox pause, gateway configuration, AVIF rendition | Member change, verified rendition or daytime check |
 * | Parked probe | Unknown Ask, pending answers, Vectorize visibility, queued Sweep | Settlement, daytime visibility check or preceding Sweep |
 * | Parked probe | Snapshot, Needs you, mail census, import-completion Sweep, history selection | First daytime admission |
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
/** An Ask waits on publication of its exact retained Email. */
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
