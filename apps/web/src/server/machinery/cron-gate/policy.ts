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

/** The longest a gate holds after repeated limits. */
export const GATE_MAX_BACKOFF_MS = 4 * 60 * 60_000;
/** The first backoff when the provider gave no Retry-After hint. */
export const GATE_BASE_BACKOFF_MS = 60_000;
/** Doubling stops after this many consecutive limits; the cap applies first in practice. */
const MAX_BACKOFF_DOUBLINGS = 8;

/** The household quiet-hours end after `ms`, or null outside quiet hours. */
export function quietHoursEndAt(ms: number): number | null {
  const offset = admissionClockOffset();
  const end = quietHoursEnd(new Date(ms + offset));
  return end ? end.getTime() - offset : null;
}

/** A stored block deadline that is still in force at `now`. */
export function activeBlock(
  blockedUntilMs: number | null | undefined,
  now: number,
): number | null {
  return blockedUntilMs != null && blockedUntilMs > now ? blockedUntilMs : null;
}

/**
 * The delay after a limit: `baseMs` doubled once per prior consecutive limit,
 * capped at {@link GATE_MAX_BACKOFF_MS}, and never shorter than the provider's
 * own Retry-After hint.
 */
export function backoffDelayMs(input: {
  priorStreak: number;
  baseMs: number;
  retryAfterMs?: number | null;
}): number {
  const doublings = Math.min(
    Math.max(input.priorStreak, 0),
    MAX_BACKOFF_DOUBLINGS,
  );
  return Math.max(
    input.retryAfterMs ?? 0,
    Math.min(GATE_MAX_BACKOFF_MS, input.baseMs * 2 ** doublings),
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

/**
 * When a gate should next wake its waiters: the earliest waiter, held past any
 * block, and past quiet hours for waiters that respect them. With no waiters a
 * live block still wakes the gate once it lifts. Null means no alarm.
 */
export function nextWakeAt(input: {
  now: number;
  blockedUntilMs: number | null;
  earliestImmediateMs: number | null;
  earliestQuietMs: number | null;
}): number | null {
  const block = activeBlock(input.blockedUntilMs, input.now);
  const held = (ready: number) =>
    block !== null ? Math.max(ready, block) : ready;
  const pastQuiet = (base: number) =>
    Math.max(base, quietHoursEndAt(Math.max(base, input.now)) ?? 0);
  const candidates: number[] = [];
  if (input.earliestImmediateMs !== null)
    candidates.push(held(input.earliestImmediateMs));
  if (input.earliestQuietMs !== null)
    candidates.push(pastQuiet(held(input.earliestQuietMs)));
  if (candidates.length === 0 && block !== null)
    candidates.push(pastQuiet(block));
  return candidates.length ? Math.min(...candidates) : null;
}
