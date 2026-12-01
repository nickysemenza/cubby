import { DERIVED_SNAPSHOT_PASS } from "~/server/generic/derived/repo/snapshot-state";
import { rebuildSnapshotPage } from "~/server/generic/derived/service/rebuild";
import { definePass, runClaimedPages } from "~/server/kernel/api";

import { derivedComputes } from "./derived-computes";

// The publication cursor continues across windows. Each claim runs pages
// until its lease or admitting window runs short.
export const derivedSnapshotPass = definePass({
  name: DERIVED_SNAPSHOT_PASS,
  activeStart: "restart",
  window: "routine",
  gate: "queued",
  routinePriority: true,
  run: (db, cursor, claim) =>
    runClaimedPages(claim, cursor, (page) =>
      rebuildSnapshotPage(db, derivedComputes, page, claim),
    ),
});
