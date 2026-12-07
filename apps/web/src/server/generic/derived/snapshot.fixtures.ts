import { fromPartial } from "@total-typescript/shoehorn";

import { admissionClockOffset, quietHoursEnd } from "~/lib/household-date";
import { getHouseholdMachineryNamespace, withCfEnv } from "~/server/cf-env";
import type { Database } from "~/server/db/database";
import type { DerivedComputes } from "~/server/generic/derived/repo/compute";
import {
  rebuildActive,
  requestDerivedRebuild,
} from "~/server/generic/derived/repo/rebuild";
import {
  DERIVED_SNAPSHOT_KEY,
  DERIVED_SNAPSHOT_PASS,
} from "~/server/generic/derived/repo/snapshot-state";
import { rebuildSnapshotPage } from "~/server/generic/derived/service/rebuild";
import { runDispatchedPass } from "~/server/kernel/api";
import { defineModule, definePass } from "~/server/kernel/declare";
import { createKernel } from "~/server/kernel/kernel";
import { HouseholdMachineryFake } from "~/server/testing/household-machinery";
import { derivedSnapshotPass } from "~/server/workflows/derived-snapshot-pass";

const fallbackMachinery = new WeakMap<Database, HouseholdMachineryFake>();

function resolveMachinery(db: Database): {
  fake: HouseholdMachineryFake;
  bound: boolean;
} {
  const existing = getHouseholdMachineryNamespace()?.getByName("household");
  if (existing instanceof HouseholdMachineryFake) {
    return { fake: existing, bound: true };
  }
  let fake = fallbackMachinery.get(db);
  if (!fake) {
    fake = new HouseholdMachineryFake();
    fallbackMachinery.set(db, fake);
  }
  return { fake, bound: false };
}

function claimSnapshotPass(fake: HouseholdMachineryFake, now = Date.now()) {
  const row = fake.passes.get(
    `${DERIVED_SNAPSHOT_PASS}\u0000${DERIVED_SNAPSHOT_KEY}`,
  );
  if (!row || (row.state !== "due" && row.state !== "waiting")) return null;
  if (row.claimToken !== null || row.nextDueAt === null) return null;
  if (Date.parse(row.nextDueAt) > now) return null;
  const offset = admissionClockOffset();
  if (
    quietHoursEnd(new Date(now + offset)) !== null &&
    row.routine &&
    row.admittedAt === null
  ) {
    return null;
  }
  const token = crypto.randomUUID();
  row.state = "running";
  row.claimToken = token;
  row.claimDeadline = new Date(now + 90_000).toISOString();
  row.lastStartedAt = new Date(now).toISOString();
  row.admittedAt = row.admittedAt ?? new Date(now).toISOString();
  row.waitCause = null;
  if (row.restartFloorMs !== null && row.censusStartedAt === null) {
    row.censusStartedAt = new Date(now).toISOString();
  }
  row.updatedAt = new Date(now).toISOString();
  return { name: row.name, key: row.key, token };
}

function waitOrAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/** Existing database journeys drive the real claim and atomic Pass publication via HouseholdMachineryFake. */
export async function runSnapshotPage(
  db: Database,
  computes: DerivedComputes,
  options: { force?: boolean; signal?: AbortSignal } = {},
): Promise<boolean> {
  if (options.signal?.aborted) return false;
  const { fake, bound } = resolveMachinery(db);
  const run = async () => {
    if (options.force) await requestDerivedRebuild(db);
    const pass = definePass({
      name: derivedSnapshotPass.name,
      gateLane: derivedSnapshotPass.gateLane,
      activeStart: derivedSnapshotPass.activeStart,
      run: (database, cursor, claim) =>
        rebuildSnapshotPage(database, computes, cursor, claim),
    });
    const kernel = createKernel([
      defineModule({ name: "snapshot-fixture", passes: [pass] }),
    ]);
    const target = claimSnapshotPass(fake);
    const ran = target
      ? await runDispatchedPass(db, kernel.registry, target)
      : false;
    const active = await rebuildActive(db);
    if (!ran && active) {
      if (options.signal?.aborted) return false;
      // A restarted cycle drops its promotion. An explicit fixture drain can resume it overnight.
      if (quietHoursEnd()) await requestDerivedRebuild(db);
      await waitOrAbort(50, options.signal);
    }
    if (!bound && active) {
      const row = fake.passes.get(
        `${DERIVED_SNAPSHOT_PASS}\u0000${DERIVED_SNAPSHOT_KEY}`,
      );
      if (
        row &&
        row.claimToken === null &&
        row.waitCause === "gate_contention" &&
        row.nextDueAt !== null &&
        Date.parse(row.nextDueAt) > Date.now()
      ) {
        await waitOrAbort(50, options.signal);
        row.nextDueAt = new Date().toISOString();
        row.state = "due";
        row.waitCause = null;
      }
    }
    return options.signal?.aborted ? false : active;
  };
  return bound
    ? run()
    : withCfEnv(fromPartial<Env>({ HOUSEHOLD_MACHINERY: fake.namespace }), run);
}
