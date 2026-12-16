// Types only, importing nothing but schema types: the global
// worker-environment.d.ts reaches this file through worker-bindings.ts, and
// tsc re-checks the whole program after an edit to anything it reaches
// (`git show 18f8bd430:docs/reports/local-check-performance.md`).
import type { FoodLookupParam, FoodSummary } from "@cubby/schemas/usda-food";

import type {
  FoodSearchArgs,
  FoodSearchPage,
  ReleaseCounts,
  ReleaseStatus,
} from "../../release";

/** What callers reach through a `USDA_RELEASE` stub; one object per USDA release. */
export interface UsdaReleaseRpc {
  status(): Promise<ReleaseStatus>;
  /** Resumes a failed load from its last committed shard. */
  resume(): Promise<ReleaseStatus>;
  counts(): Promise<ReleaseCounts>;
  getFood(fdcId: number): Promise<FoodSummary | null>;
  lookupBatch(lookups: FoodLookupParam[]): Promise<Array<FoodSummary | null>>;
  search(args: FoodSearchArgs): Promise<FoodSearchPage>;
}
