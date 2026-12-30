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

/** Parse an optional ISO timestamp and return epoch ms only when strictly ahead of `nowMs`. */
export function futureTimestampMs(
  iso: string | null | undefined,
  nowMs: number,
): number | null {
  if (!iso) return null;
  const until = Date.parse(iso);
  return Number.isFinite(until) && until > nowMs ? until : null;
}

/** Whether any gate still has an unblock time ahead, so a clock should tick. */
export const hasFutureUnblock = (
  gates: readonly ProviderGateState[],
  nowMs: number,
) => gates.some((gate) => futureTimestampMs(gate.blockedUntil, nowMs) !== null);

/** `+4 min 12 s` while the gate is closed ahead of now; null otherwise. */
export function gateCountdown(
  gate: ProviderGateState,
  nowMs: number,
): string | null {
  const until = futureTimestampMs(gate.blockedUntil, nowMs);
  return until === null ? null : formatCountdown(until, nowMs);
}
