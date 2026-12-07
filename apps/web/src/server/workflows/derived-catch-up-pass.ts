import { DERIVED_CATCH_UP_PASS } from "~/server/generic/derived/repo/snapshot-state";
import { catchUpDerivedPage } from "~/server/generic/derived/service/catch-up";
import { definePass } from "~/server/kernel/declare";

import { derivedComputes } from "./derived-computes";

/**
 * Immediate catalog-lane catch-up for stale `Recipe.totals` and missing
 * `SearchDocument` rows.
 */
export const derivedCatchUpPass = definePass({
  name: DERIVED_CATCH_UP_PASS,
  continuation: true,
  activeStart: "restart",
  retryExhausted: true,
  gateLane: "catalog",
  run: (db, cursor, claim) =>
    catchUpDerivedPage(db, derivedComputes, cursor, claim),
});
