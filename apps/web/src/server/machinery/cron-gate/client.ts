import { retryDoCall } from "~/server/lib/do-retry";

import type {
  CronGateAdmission,
  CronGateJobKey,
  CronGateProviderKey,
  CronGateProviderOutcome,
  CronGateProviderState,
  CronGateRpc,
  CronGateSlotResult,
  CronGateStatus,
  CronGateTickResult,
} from "./rpc";

export const CRON_GATE_SINGLETON_NAME = "household";
export const CRON_GATE_LOCATION_HINT = "wnam" as const;

export type CronGateNamespaceLike = {
  idFromName(name: string): unknown;
  get(id: unknown, options?: { locationHint?: "wnam" }): CronGateRpc;
};

export function getCronGateStubFromNamespace(
  ns: CronGateNamespaceLike | undefined,
): CronGateRpc | null {
  if (!ns) return null;
  return ns.get(ns.idFromName(CRON_GATE_SINGLETON_NAME), {
    locationHint: CRON_GATE_LOCATION_HINT,
  });
}

/**
 * Returns the singleton `CronGateDO` stub from the active Worker env.
 * Wired to `getCronGateNamespace()` once `CRON_GATE` is bound in `cloudflare.config.ts`.
 */
export function getCronGateStub(): CronGateRpc | null {
  return getCronGateStubFromNamespace(undefined);
}

export async function tickCronGate(
  stub: CronGateRpc | null,
  scheduledTimeMs: number,
): Promise<CronGateTickResult | null> {
  if (!stub) return null;
  return retryDoCall(() => stub.tick(scheduledTimeMs), { maxAttempts: 2 });
}

export async function checkCronProviderGate(
  stub: CronGateRpc | null,
  provider: CronGateProviderKey,
  options?: { respectQuietHours?: boolean; nowMs?: number },
): Promise<CronGateAdmission> {
  if (!stub) return { admitted: true };
  return retryDoCall(() => stub.checkProviderGate(provider, options), {
    maxAttempts: 2,
  });
}

export async function recordCronProviderOutcome(
  stub: CronGateRpc | null,
  provider: CronGateProviderKey,
  outcome: CronGateProviderOutcome,
  nowMs?: number,
): Promise<CronGateProviderState | null> {
  if (!stub) return null;
  return retryDoCall(
    () => stub.recordProviderOutcome(provider, outcome, nowMs),
    {
      maxAttempts: 2,
    },
  );
}

export async function clearCronProviderGate(
  stub: CronGateRpc | null,
  provider: CronGateProviderKey,
  nowMs?: number,
): Promise<CronGateProviderState | null> {
  if (!stub) return null;
  return retryDoCall(() => stub.clearProviderGate(provider, nowMs), {
    maxAttempts: 2,
  });
}

export async function acquireCronGateSlot(
  stub: CronGateRpc | null,
  pool: string,
  holderId: string,
  options?: { maxSlots?: number; leaseMs?: number; nowMs?: number },
): Promise<CronGateSlotResult> {
  if (!stub) {
    return {
      acquired: true,
      activeCount: 1,
      expiresAtMs:
        (options?.nowMs ?? Date.now()) + (options?.leaseMs ?? 600_000),
    };
  }
  return retryDoCall(() => stub.acquireSlot(pool, holderId, options), {
    maxAttempts: 2,
  });
}

export async function releaseCronGateSlot(
  stub: CronGateRpc | null,
  pool: string,
  holderId: string,
): Promise<void> {
  if (!stub) return;
  try {
    await retryDoCall(() => stub.releaseSlot(pool, holderId), {
      maxAttempts: 2,
    });
  } catch {
    // SILENT: Slot leases carry a bounded TTL and self-heal if release fails.
  }
}

export async function recordCronJobOutcome(
  stub: CronGateRpc | null,
  jobKey: CronGateJobKey,
  outcome: {
    startedAtMs?: number | null;
    finishedAtMs?: number | null;
    status: "ok" | "error" | "running";
    error?: string | null;
  },
  nowMs?: number,
): Promise<void> {
  if (!stub) return;
  try {
    await retryDoCall(() => stub.recordJobOutcome(jobKey, outcome, nowMs), {
      maxAttempts: 2,
    });
  } catch {
    // SILENT: Job outcome telemetry is best-effort; cron slot is already recorded.
  }
}

export async function readCronGateStatus(
  stub: CronGateRpc | null,
  nowMs?: number,
): Promise<CronGateStatus | null> {
  if (!stub) return null;
  return retryDoCall(() => stub.status(nowMs), { maxAttempts: 2 });
}
