import type { EntityPhase } from "@cubby/schemas/entity-definitions/definition-constants";
import type { RecordStage as KernelStage } from "@cubby/schemas/field-provenance";
import { AGENT_AUTHORIZATION_WAIT } from "@cubby/schemas/import-run-agent";
import type { RunHealth, RunWaitingOn } from "@cubby/schemas/run-health";
import { useEffect, useState } from "react";

import {
  SHOP_RATE_LIMIT_LABEL,
  SHOP_RATE_LIMIT_WAIT,
} from "~/domains/run/shop-rate-limit-wait";
import { formatInstant } from "~/lib/date-format";

import { humanizeKey } from "./run-view-model";

export type RunVerdict = RunHealth["verdict"];

/** How each health verdict draws through `StateBadge`. */
export const VERDICT_BADGE = {
  progressing: { label: "Progressing", stage: "working", phase: "active" },
  waiting: { label: "Waiting", stage: "waiting", phase: "active" },
  held: { label: "Held", stage: "waiting", phase: "active" },
  stalled: { label: "Stalled", stage: "working", phase: "active" },
  needs_you: { label: "Needs you", stage: "needs_you", phase: "needs" },
  ended: { label: "Ended", stage: "ended", phase: "finished" },
} as const satisfies Record<
  RunVerdict,
  { label: string; stage: KernelStage; phase: EntityPhase }
>;

/** The member-facing sentence for a kernel wait cause (and the `timer` fallback). */
const WAIT_CAUSE_LABEL: Record<string, string> = {
  quiet_hours: "Held for quiet hours",
  rate_limited: "Paused for rate limit",
  rate_limit: "Paused for rate limit",
  [SHOP_RATE_LIMIT_WAIT]: SHOP_RATE_LIMIT_LABEL,
  funding: "Waiting for AI funding",
  authorization: AGENT_AUTHORIZATION_WAIT,
  gate_contention: "Waiting on money write gate",
  coordinator_slots_full: "Waiting for an import slot",
  provider_capacity: "Waiting for provider capacity",
  in_flight: "Waiting on in-flight work",
  configuration: "Waiting on configuration",
  rendition: "Waiting for an image rendition",
  sweep_turn: "Waiting for its sweep turn",
  device: "Waiting on a device",
  timer: "Scheduled retry",
};

export const waitCauseLabel = (cause: string) =>
  WAIT_CAUSE_LABEL[cause] ?? humanizeKey(cause);

export const runHealthBadge = (health: RunHealth) => {
  const badge = VERDICT_BADGE[health.verdict];
  return health.verdict === "waiting" &&
    health.waitingOn?.cause === SHOP_RATE_LIMIT_WAIT
    ? { ...badge, label: SHOP_RATE_LIMIT_LABEL }
    : badge;
};

export const canWakeRunNow = (health: RunHealth) =>
  health.waitingOn?.cause !== SHOP_RATE_LIMIT_WAIT &&
  (health.verdict === "held" ||
    health.verdict === "waiting" ||
    health.verdict === "stalled");

/**
 * A span that waits rather than computes. Every recorded wait cause is a
 * hold, so a quiet-hours night never reads as slow work.
 */
export const isHoldCause = (cause: string | null | undefined) =>
  cause !== null && cause !== undefined && cause !== "in_flight";

/** `+38 s`, `+4 min 12 s`, `+3 h 12 min`; `now` once it has passed. */
export function formatCountdown(untilMs: number, nowMs: number): string {
  const seconds = Math.ceil((untilMs - nowMs) / 1000);
  if (seconds <= 0) return "now";
  if (seconds < 60) return `+${seconds} s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) {
    const rest = seconds % 60;
    return rest ? `+${minutes} min ${rest} s` : `+${minutes} min`;
  }
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest ? `+${hours} h ${rest} min` : `+${hours} h`;
}

/** `12 s`, `4 min`, `3 h 5 min`, `2 d` — an age without false precision. */
export function formatAge(seconds: number): string {
  if (seconds < 60) return `${Math.round(seconds)} s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48)
    return minutes % 60 ? `${hours} h ${minutes % 60} min` : `${hours} h`;
  return `${Math.floor(hours / 24)} d`;
}

export const clockTime = (at: string) => formatInstant(at, "clock");

/**
 * The exact wait: its cause, the pass or ask holding it when that adds
 * anything, and the time it lifts with a live countdown.
 */
function waitLine(wait: RunWaitingOn, nowMs: number): string {
  const label = waitCauseLabel(wait.cause);
  const detail =
    wait.detail && wait.detail.toLowerCase() !== label.toLowerCase()
      ? ` · ${wait.detail}`
      : "";
  const until = wait.until
    ? ` until ${clockTime(wait.until)} (${formatCountdown(Date.parse(wait.until), nowMs)})`
    : "";
  return `${label}${detail}${until}`;
}

/** The muted reason after the verdict badge. */
export function verdictReason(health: RunHealth, nowMs: number): string | null {
  const wait = health.waitingOn;
  if (
    health.verdict === "waiting" &&
    wait?.cause === SHOP_RATE_LIMIT_WAIT &&
    wait.until
  ) {
    return `Retry at ${clockTime(wait.until)} (${formatCountdown(Date.parse(wait.until), nowMs)})`;
  }
  if (health.waitingOn) return waitLine(health.waitingOn, nowMs);
  if (health.verdict === "stalled")
    return health.stallReason ?? "No progress and no scheduled wake";
  if (health.verdict === "needs_you") return "Waiting for your decision";
  return null;
}

/** Passes whose attempts are spent: the slice `retry_failed_slice` re-admits. */
export const failedPasses = (health: RunHealth) =>
  health.debug.passes.filter(
    (pass): pass is Exclude<typeof pass, { source: "step" }> =>
      "stage" in pass &&
      (pass.stage === "stuck" ||
        (pass.lastError !== null && pass.attempts >= pass.maxAttempts)),
  );

/**
 * A clock that ticks every second while `active`, so countdowns move between
 * reads. Inactive, it holds the time it was last active (or mounted).
 */
export function useSecondClock(active: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1_000);
    return () => clearInterval(timer);
  }, [active]);
  return now;
}
