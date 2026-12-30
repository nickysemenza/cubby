/**
 * Provider gate policy shared by every gate adapter (ADR 0034 / ADR 0036).
 * ShopAccountDO and CronGateDO keep their own storage and authorization;
 * both call this module for backoff, quiet-hours deferral, admission and
 * status. Every function takes the clock as an argument and touches no
 * storage.
 */
import type {
  ProviderGateState,
  ProviderGateStatus,
} from "@cubby/schemas/provider-gate";

import { admissionClockOffset, quietHoursEnd } from "~/lib/household-date";

/** The default longest a gate holds after repeated limits. */
const GATE_MAX_BACKOFF_MS = 4 * 60 * 60_000;
/** The first backoff when the provider gave no Retry-After hint. */
export const GATE_BASE_BACKOFF_MS = 60_000;
/** Doubling stops after this many consecutive limits; `maxBackoffMs` caps first. */
const MAX_BACKOFF_DOUBLINGS = 12;
/** Minimum requeue delay for a deferred job (prevents hot loops on epoch-0/past dates). */
export const DEFERRED_MIN_DELAY_SECONDS = 15;
/** Cloudflare Queue maximum per-message delay (12 hours). */
export const DEFERRED_MAX_DELAY_SECONDS = 43_200;

/** The household quiet-hours end after `ms`, or null outside quiet hours. */
export function quietHoursEndAt(ms: number): number | null {
  const offset = admissionClockOffset();
  const end = quietHoursEnd(new Date(ms + offset));
  return end ? end.getTime() - offset : null;
}

/**
 * Bounded requeue delay in seconds for a `WorkDeferredError`, clamping past or
 * epoch-0 deadlines (e.g. `WorkRetainedOriginalPendingError`) to at least 15s,
 * capping at Cloudflare Queue's 43,200s limit, honoring daytime fallbacks for
 * parked probes (`configuration`/`rendition`), and deferring provider/capacity
 * waits that hit or land in quiet hours until 07:00 PT (ADR 0030).
 */
export function deferredWorkDelaySeconds(
  deferred: { until: Date; probe?: "configuration" | "rendition" },
  options?: {
    nowMs?: number;
    minSeconds?: number;
    maxSeconds?: number;
    probeFallbackAtMs?: number;
  },
): number {
  const nowMs = options?.nowMs ?? Date.now();
  const minSeconds = options?.minSeconds ?? DEFERRED_MIN_DELAY_SECONDS;
  const maxSeconds = options?.maxSeconds ?? DEFERRED_MAX_DELAY_SECONDS;
  const untilMs = deferred.until.getTime();
  const floorMs = nowMs + minSeconds * 1_000;
  let targetMs: number;
  if (
    deferred.probe !== undefined &&
    (!Number.isFinite(untilMs) || untilMs <= nowMs) &&
    options?.probeFallbackAtMs !== undefined &&
    Number.isFinite(options.probeFallbackAtMs)
  ) {
    targetMs = Math.max(floorMs, options.probeFallbackAtMs);
  } else if (Number.isFinite(untilMs)) {
    targetMs = Math.max(floorMs, untilMs);
  } else {
    targetMs = floorMs;
  }
  const quietEnd = quietHoursEndAt(nowMs) ?? quietHoursEndAt(targetMs);
  if (quietEnd !== null) {
    targetMs = Math.max(targetMs, quietEnd);
  }
  const rawSeconds = Math.ceil((targetMs - nowMs) / 1_000);
  return Math.min(maxSeconds, Math.max(minSeconds, rawSeconds));
}

/** A stored block deadline that is still in force at `now`. */
function activeBlock(
  blockedUntilMs: number | null | undefined,
  now: number,
): number | null {
  return blockedUntilMs != null && blockedUntilMs > now ? blockedUntilMs : null;
}

/**
 * The delay after a limit: `baseMs` doubled once per prior consecutive limit,
 * capped at `maxBackoffMs` (default {@link GATE_MAX_BACKOFF_MS}), and never
 * shorter than the provider's own Retry-After hint.
 */
function backoffDelayMs(input: {
  priorStreak: number;
  baseMs: number;
  retryAfterMs?: number | null;
  maxBackoffMs?: number;
}): number {
  const doublings = Math.min(
    Math.max(input.priorStreak, 0),
    MAX_BACKOFF_DOUBLINGS,
  );
  const cap = input.maxBackoffMs ?? GATE_MAX_BACKOFF_MS;
  return Math.max(
    input.retryAfterMs ?? 0,
    Math.min(cap, input.baseMs * 2 ** doublings),
  );
}

/** The gate after a provider call settles. */
export function settleOutcome(
  gate: {
    streak: number;
    blockedUntilMs: number | null;
    upstream429Count: number;
  },
  outcome:
    | { kind: "ok" }
    | {
        kind: "rate_limited" | "funding";
        baseMs: number;
        retryAfterMs?: number | null;
        maxBackoffMs?: number;
        upstream: boolean;
      },
  now: number,
): {
  status: Extract<ProviderGateStatus, "open" | "rate_limited" | "funding">;
  streak: number;
  blockedUntilMs: number | null;
  upstream429Count: number;
} {
  if (outcome.kind === "ok")
    return {
      status: "open",
      streak: 0,
      blockedUntilMs: null,
      upstream429Count: gate.upstream429Count,
    };
  const delay = backoffDelayMs({
    priorStreak: gate.streak,
    baseMs: outcome.baseMs,
    retryAfterMs: outcome.retryAfterMs,
    maxBackoffMs: outcome.maxBackoffMs,
  });
  return {
    status: outcome.kind,
    streak: gate.streak + 1,
    // A later limit never shortens a block already in force.
    blockedUntilMs: Math.max(gate.blockedUntilMs ?? 0, now + delay),
    upstream429Count: gate.upstream429Count + (outcome.upstream ? 1 : 0),
  };
}

/** Whether a caller may use the provider now, and if not, until when and why. */
export function admission(input: {
  now: number;
  blockedUntilMs: number | null;
  blockedStatus: "funding" | "rate_limited";
  readyAtMs?: number;
  respectQuietHours: boolean;
}):
  | { admitted: true }
  | {
      admitted: false;
      cause: "funding" | "rate_limited" | "quiet_hours";
      retryAtMs: number;
      deferredByBlock: boolean;
    } {
  const block = activeBlock(input.blockedUntilMs, input.now);
  const quietEnd = input.respectQuietHours ? quietHoursEndAt(input.now) : null;
  const ready = input.readyAtMs ?? input.now;
  if (block === null && quietEnd === null && ready <= input.now)
    return { admitted: true };
  return {
    admitted: false,
    cause:
      block !== null
        ? input.blockedStatus
        : quietEnd !== null
          ? "quiet_hours"
          : "rate_limited",
    retryAtMs: Math.max(ready, block ?? 0, quietEnd ?? 0),
    deferredByBlock: block !== null,
  };
}

/** The public status a gate reports, with quiet hours extending any block. */
export function gateStatus(input: {
  now: number;
  connected: boolean;
  blockedUntilMs: number | null;
  blockedStatus: "funding" | "rate_limited";
  waitingRunCount: number;
}): Pick<ProviderGateState, "status" | "blockedUntil"> {
  if (!input.connected) return { status: "disconnected", blockedUntil: null };
  const quietEnd = quietHoursEndAt(input.now);
  const block = activeBlock(input.blockedUntilMs, input.now);
  if (block !== null)
    return {
      status: input.blockedStatus,
      blockedUntil: new Date(Math.max(block, quietEnd ?? 0)).toISOString(),
    };
  if (quietEnd !== null && input.waitingRunCount > 0)
    return {
      status: "quiet_hours",
      blockedUntil: new Date(quietEnd).toISOString(),
    };
  return { status: "open", blockedUntil: null };
}
