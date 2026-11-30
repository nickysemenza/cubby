import { DERIVED_SNAPSHOT_PASS } from "~/server/generic/derived/repo/snapshot-state";
import { rebuildSnapshotPage } from "~/server/generic/derived/service/rebuild";
import { definePass, runClaimedPages } from "~/server/kernel/api";

import { derivedComputes } from "./derived-computes";

// Deterministic and unpaid, it must finish a cycle inside routine windows
// that import passes crowd: its page writes queue for the write gate, and one
// claim runs pages until its lease or window runs short.
export const derivedSnapshotPass = definePass({
  name: DERIVED_SNAPSHOT_PASS,
  activeStart: "restart",
  window: "routine",
  gate: "queued",
  run: (db, cursor, claim) =>
    runClaimedPages(claim, cursor, (page) =>
      rebuildSnapshotPage(db, derivedComputes, page, claim),
    ),
});
