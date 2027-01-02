import { getCronGateNamespace } from "~/server/cf-env";
import { retryDoCall } from "~/server/lib/do-retry";

import type {
  CronGateAdmission,
  CronGateJobKey,
  CronGateProviderKey,
  CronGateProviderOutcome,
  CronGateProviderState,
  CronGateRpc,
  CronGateSettingKey,
  CronGateSlotOptions,
  CronGateSlotResult,
  CronGateStatus,
  SweepClaimInput,
  SweepClaimResult,
  SweepHold,
  SweepOutcome,
  SweepSettlement,
} from "./rpc";

export const COORDINATOR_SLOT_POOL = "coordinator";

const CRON_GATE_SINGLETON_NAME = "household";
const CRON_GATE_LOCATION_HINT = "wnam" as const;

type CronGateNamespaceLike = {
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

/** Returns the singleton `CronGateDO` stub from the active Worker env. */
export function getCronGateStub(): CronGateRpc | null {
  return getCronGateStubFromNamespace(getCronGateNamespace());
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

/**
 * Acquire `holderId`'s lease in `pool` under `leaseToken`. Retrying with the
 * same token renews rather than refuses, so a transport retry stays idempotent.
 */
export async function acquireCronGateSlot(
  stub: CronGateRpc | null,
  pool: string,
  holderId: string,
  leaseToken: string,
  options?: CronGateSlotOptions,
): Promise<CronGateSlotResult> {
  if (!stub) {
    return {
      acquired: true,
      activeCount: 1,
      expiresAtMs:
        (options?.nowMs ?? Date.now()) + (options?.leaseMs ?? 600_000),
    };
  }
  return retryDoCall(
    () => stub.acquireSlot(pool, holderId, leaseToken, options),
    { maxAttempts: 2 },
  );
}

/** Release the lease `leaseToken` owns; another caller's live lease stays held. */
export async function releaseCronGateSlot(
  stub: CronGateRpc | null,
  pool: string,
  holderId: string,
  leaseToken: string,
): Promise<void> {
  if (!stub) return;
  try {
    await retryDoCall(() => stub.releaseSlot(pool, holderId, leaseToken), {
      maxAttempts: 2,
    });
  } catch {
    // SILENT: Slot leases carry a bounded TTL and self-heal if release fails.
  }
}

/** Without a gate (tests) every sweep request owns its chain. */
export async function claimCronGateSweep(
  stub: CronGateRpc | null,
  pool: string,
  input: SweepClaimInput,
): Promise<SweepClaimResult> {
  if (!stub)
    return {
      status: "owned",
      expiresAtMs: Date.now() + input.leaseMs,
      full: input.ask !== "mail" && input.ask !== "targeted",
      targeted: input.ask === "targeted",
      restart: input.ask !== "continue" && input.ask !== "adopt",
      mail: false,
      manual: input.manual ?? false,
    };
  return retryDoCall(() => stub.claimSweep(pool, input), { maxAttempts: 2 });
}

export async function renewCronGateSweep(
  stub: CronGateRpc | null,
  pool: string,
  token: string,
  leaseMs: number,
): Promise<SweepHold> {
  if (!stub) return { held: true, expiresAtMs: Date.now() + leaseMs };
  return retryDoCall(() => stub.renewSweep(pool, token, leaseMs), {
    maxAttempts: 2,
  });
}

export async function settleCronGateSweep(
  stub: CronGateRpc | null,
  pool: string,
  token: string,
  outcome: SweepOutcome,
): Promise<SweepSettlement> {
  if (!stub) return { held: true, more: false };
  return retryDoCall(() => stub.settleSweep(pool, token, outcome), {
    maxAttempts: 2,
  });
}

export async function pauseCronGateSweep(
  stub: CronGateRpc | null,
  pool: string,
  from: string,
): Promise<{ paused: boolean }> {
  if (!stub) return { paused: true };
  return retryDoCall(() => stub.pauseSweep(pool, from), { maxAttempts: 2 });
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

/** A household setting, or null when unset or the singleton is unbound (tests). */
export async function readCronGateSetting(
  stub: CronGateRpc | null,
  key: CronGateSettingKey,
): Promise<string | null> {
  if (!stub) return null;
  return retryDoCall(() => stub.getSetting(key), { maxAttempts: 2 });
}

/** Writes a household setting; `ifCurrent` makes it a compare-and-set. */
export async function writeCronGateSetting(
  stub: CronGateRpc | null,
  key: CronGateSettingKey,
  value: string | null,
  options?: { ifCurrent?: string | null },
): Promise<{ applied: boolean; value: string | null }> {
  if (!stub) return { applied: false, value: null };
  return retryDoCall(() => stub.setSetting(key, value, options), {
    maxAttempts: 2,
  });
}
