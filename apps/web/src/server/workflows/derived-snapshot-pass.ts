import { DERIVED_SNAPSHOT_PASS } from "~/server/generic/derived/repo/snapshot-state";
import { rebuildSnapshotPage } from "~/server/generic/derived/service/rebuild";
import { definePass, runClaimedPages } from "~/server/kernel/api";

import { derivedComputes } from "./derived-computes";

// Each claim advances the publication cursor until its lease runs short.
export const derivedSnapshotPass = definePass({
  name: DERIVED_SNAPSHOT_PASS,
  activeStart: "restart",
  gate: "queued",
  routinePriority: true,
  run: (db, cursor, claim) =>
    runClaimedPages(claim, cursor, (page) =>
      rebuildSnapshotPage(db, derivedComputes, page, claim),
    ),
});
