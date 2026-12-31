import type { ProviderGateStatus } from "@cubby/schemas/provider-gate";

/** The member-facing name of each gate status. */
export const GATE_STATUS_LABEL = {
  open: "Open",
  rate_limited: "Rate limited",
  quiet_hours: "Quiet hours",
  funding: "Funding wait",
  disconnected: "Disconnected",
} as const satisfies Record<ProviderGateStatus, string>;

/**
 * Provider rate limits and funding waits must be respected while active.
 * Only an expired rate-limit gate that failed to lift on its own is eligible
 * to be manually cleared.
 */
export function canClearProviderBlock({
  status,
  failureClass,
  blockedUntil,
  nowMs,
}: {
  status?: ProviderGateStatus;
  failureClass?: string | null;
  blockedUntil?: string | null;
  nowMs: number;
}): boolean {
  if ((status ?? failureClass) !== "rate_limited" || !blockedUntil)
    return false;
  if (failureClass === "funding_wait") return false;
  const expiresAt = Date.parse(blockedUntil);
  return Number.isFinite(expiresAt) && expiresAt <= nowMs;
}
