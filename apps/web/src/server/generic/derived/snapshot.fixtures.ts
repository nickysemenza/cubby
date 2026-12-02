import { quietHoursEnd } from "~/lib/household-date";
import type { Database } from "~/server/db/database";
import type { DerivedComputes } from "~/server/generic/derived/repo/compute";
import {
  rebuildActive,
  requestDerivedRebuild,
} from "~/server/generic/derived/repo/rebuild";
import { rebuildSnapshotPage } from "~/server/generic/derived/service/rebuild";
import { createKernel, defineModule, definePass } from "~/server/kernel/api";
import { runOnePass } from "~/server/kernel/pass";
import { derivedSnapshotPass } from "~/server/workflows/derived-snapshot-pass";

/** Existing database journeys drive the real claim and atomic Pass publication. */
export async function runSnapshotPage(
  db: Database,
  computes: DerivedComputes,
  options: { force?: boolean } = {},
): Promise<boolean> {
  if (options.force) await requestDerivedRebuild(db);
  const pass = definePass({
    name: derivedSnapshotPass.name,
    activeStart: derivedSnapshotPass.activeStart,
    gate: derivedSnapshotPass.gate,
    run: (database, cursor, claim) =>
      rebuildSnapshotPage(database, computes, cursor, claim),
  });
  const kernel = createKernel([
    defineModule({ name: "snapshot-fixture", passes: [pass] }),
  ]);
  const ran = await runOnePass(db, kernel.registry);
  const active = await rebuildActive(db);
  if (!ran && active) {
    // A restarted cycle drops its promotion. An explicit fixture drain can resume it overnight.
    if (quietHoursEnd()) await requestDerivedRebuild(db);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return active;
}
