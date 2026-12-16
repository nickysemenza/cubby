import type {
  ProviderGateState,
  ProviderGateStatus,
} from "@cubby/schemas/provider-gate";

import { formatCountdown } from "~/domains/run/ui/run-health-model";

/** The member-facing name of each gate status. */
export const GATE_STATUS_LABEL = {
  open: "Open",
  rate_limited: "Rate limited",
  quiet_hours: "Quiet hours",
  funding: "Funding wait",
  disconnected: "Disconnected",
} as const satisfies Record<ProviderGateStatus, string>;

/** A gate that is holding work back: closed for a reason Cubby will lift. */
export const isBlockedGate = (gate: ProviderGateState) =>
  gate.status !== "open" && gate.status !== "disconnected";

const futureMs = (gate: ProviderGateState, nowMs: number) => {
  if (!gate.blockedUntil) return null;
  const until = Date.parse(gate.blockedUntil);
  return until > nowMs ? until : null;
};

/** Whether any gate still has an unblock time ahead, so a clock should tick. */
export const hasFutureUnblock = (
  gates: readonly ProviderGateState[],
  nowMs: number,
) => gates.some((gate) => futureMs(gate, nowMs) !== null);

/** The soonest unblock among blocked gates, as epoch ms; null when none is ahead. */
export function earliestUnblockMs(
  gates: readonly ProviderGateState[],
  nowMs: number,
): number | null {
  let earliest: number | null = null;
  for (const gate of gates) {
    if (!isBlockedGate(gate)) continue;
    const until = futureMs(gate, nowMs);
    if (until !== null && (earliest === null || until < earliest))
      earliest = until;
  }
  return earliest;
}

/** `+4 min 12 s` while the gate is closed ahead of now; null otherwise. */
export function gateCountdown(
  gate: ProviderGateState,
  nowMs: number,
): string | null {
  const until = futureMs(gate, nowMs);
  return until === null ? null : formatCountdown(until, nowMs);
}
