import {
  getHouseholdMachineryNamespace,
  getProviderGateNamespace,
  getRunNamespace,
} from "~/server/cf-env";
import { retryDoCall } from "~/server/lib/do-retry";

import type {
  CheckpointPassInput,
  MarkDirtyDrainedInput,
  NotifyDirtyInput,
  ParkedCauseKind,
  ScheduledPassEntry,
  SchedulePassInput,
  SchedulePassResult,
  SettlePassInput,
  SettlePassResult,
  WakePassesResult,
  WakePassTarget,
  WakeWaitingByCauseInput,
  WakeWaitingByCauseResult,
} from "./household/rpc";
import type { HostedRunPurpose } from "./run/rpc";

const MACHINERY_LOCATION_HINT = "wnam" as const;
const HOUSEHOLD_MACHINERY_NAME = "household";

export function getHouseholdMachineryStub() {
  const ns = getHouseholdMachineryNamespace();
  if (!ns) return null;
  return ns.get(ns.idFromName(HOUSEHOLD_MACHINERY_NAME), {
    locationHint: MACHINERY_LOCATION_HINT,
  });
}

export function getProviderGateStub(name: string) {
  const ns = getProviderGateNamespace();
  if (!ns) return null;
  return ns.get(ns.idFromName(name), {
    locationHint: MACHINERY_LOCATION_HINT,
  });
}

export function getRunStub(runId: string) {
  const ns = getRunNamespace();
  if (!ns) return null;
  return ns.get(ns.idFromName(runId), {
    locationHint: MACHINERY_LOCATION_HINT,
  });
}

export function isRunActorHostedPurpose(
  purpose: string,
): purpose is HostedRunPurpose {
  return (
    purpose === "shop_sync" ||
    purpose === "mail_discovery" ||
    purpose === "mail_import" ||
    purpose === "photo_inventory" ||
    purpose === "sweep" ||
    purpose === "maintenance" ||
    purpose === "mail_reclassify"
  );
}

export function hasRunActorBinding(): boolean {
  return Boolean(getRunNamespace());
}

/** Best-effort dirty signal to HouseholdMachineryDO after a Neon commit writes ScopeDirty. */
export async function notifyHouseholdMachineryDirty(
  input?: number | NotifyDirtyInput,
): Promise<boolean> {
  const stub = getHouseholdMachineryStub();
  if (!stub) return false;
  try {
    await retryDoCall(() => stub.notifyDirty(input), { maxAttempts: 2 });
    return true;
  } catch {
    // SILENT: Callers may fall back to direct queue wake when DO signaling fails.
    return false;
  }
}

/** Clear the fallback dirty alarm once the kernel finishes draining due work. */
export async function markHouseholdMachineryDirtyDrained(
  input?: number | MarkDirtyDrainedInput,
) {
  const stub = getHouseholdMachineryStub();
  if (!stub) return;
  try {
    await retryDoCall(() => stub.markDirtyDrained(input), { maxAttempts: 2 });
  } catch {
    // SILENT: Best-effort cleanup; an unacknowledged dirty flag only causes one bounded drain check.
  }
}

export async function scheduleMachineryPassRpc(
  input: SchedulePassInput,
): Promise<SchedulePassResult | null> {
  const stub = getHouseholdMachineryStub();
  if (!stub) return null;
  return retryDoCall(() => stub.schedulePass(input), { maxAttempts: 2 });
}

export async function settleMachineryPassRpc(
  input: SettlePassInput,
): Promise<SettlePassResult | null> {
  const stub = getHouseholdMachineryStub();
  if (!stub) return null;
  return retryDoCall(() => stub.settlePass(input), { maxAttempts: 2 });
}

export async function checkpointMachineryPassRpc(
  input: CheckpointPassInput,
): Promise<{ ok: boolean } | null> {
  const stub = getHouseholdMachineryStub();
  if (!stub) return null;
  return retryDoCall(() => stub.checkpointPass(input), { maxAttempts: 2 });
}

export async function renewMachineryPassClaimRpc(
  name: string,
  key: string,
  token: string,
  leaseMs?: number,
): Promise<{ ok: boolean; deadlineMs: number | null } | null> {
  const stub = getHouseholdMachineryStub();
  if (!stub) return null;
  return retryDoCall(() => stub.renewPassClaim(name, key, token, leaseMs), {
    maxAttempts: 2,
  });
}

export async function getScheduledMachineryPassRpc(
  name: string,
  key?: string,
): Promise<ScheduledPassEntry | null> {
  const stub = getHouseholdMachineryStub();
  if (!stub) return null;
  return retryDoCall(() => stub.getScheduledPass(name, key), {
    maxAttempts: 2,
  });
}

export async function cancelMachineryPassRpc(
  name: string,
  key: string,
): Promise<void> {
  const stub = getHouseholdMachineryStub();
  if (!stub) return;
  await retryDoCall(() => stub.cancelPass(name, key), { maxAttempts: 2 });
}

export async function wakeMachineryPasses(
  targets: readonly WakePassTarget[],
  options?: { member?: boolean; now?: number },
): Promise<WakePassesResult> {
  const stub = getHouseholdMachineryStub();
  if (!stub || targets.length === 0) return { woken: 0 };
  try {
    return await retryDoCall(() => stub.wakePasses(targets, options), {
      maxAttempts: 2,
    });
  } catch {
    return { woken: 0 };
  }
}

export async function wakeMachineryByCause(
  input: WakeWaitingByCauseInput,
): Promise<WakeWaitingByCauseResult> {
  const stub = getHouseholdMachineryStub();
  if (!stub || input.causes.length === 0) {
    return { runsWoken: 0, passesWoken: 0 };
  }
  try {
    return await retryDoCall(() => stub.wakeWaitingByCause(input), {
      maxAttempts: 2,
    });
  } catch {
    return { runsWoken: 0, passesWoken: 0 };
  }
}

/** Record that Neon holds parked probe or funding waiters so the next daytime slot runs the release pass. */
export async function noteHouseholdMachineryParkedCause(
  kind: ParkedCauseKind,
  now?: number,
): Promise<void> {
  const stub = getHouseholdMachineryStub();
  if (!stub) return;
  try {
    await retryDoCall(() => stub.noteParkedCause(kind, now), {
      maxAttempts: 2,
    });
  } catch {
    // SILENT: Best-effort signal; daily upkeep or active_runs/gate state provides fallback.
  }
}
