import {
  getHouseholdMachineryNamespace,
  getProviderGateNamespace,
  getRunNamespace,
} from "~/server/cf-env";
import { retryDoCall } from "~/server/lib/do-retry";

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

import type { HostedRunPurpose } from "./run/rpc";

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
export async function notifyHouseholdMachineryDirty(now = Date.now()) {
  const stub = getHouseholdMachineryStub();
  if (!stub) return;
  try {
    await retryDoCall(() => stub.notifyDirty(now), { maxAttempts: 2 });
  } catch {
    // SILENT: Dirty signal is best-effort; recovery falls back to the next pass/alarm cycle that already opens Neon.
  }
}

/** Clear the fallback dirty alarm once the kernel finishes draining due work. */
export async function markHouseholdMachineryDirtyDrained(now = Date.now()) {
  const stub = getHouseholdMachineryStub();
  if (!stub) return;
  try {
    await retryDoCall(() => stub.markDirtyDrained(now), { maxAttempts: 2 });
  } catch {
    // SILENT: Best-effort cleanup; an unacknowledged dirty flag only causes one bounded drain check.
  }
}
