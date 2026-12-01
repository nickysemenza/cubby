import type { Database } from "~/server/db";

import { cleanupExpiredImageProcessingOrphans } from "./image-processing.service";
export { backfillImageProcessing } from "~/server/domains/image-processing/repo/image-processing-maintenance";

/** Direct bounded cleanup; Job claims recover interrupted execution without scanners. */
export async function repairImageProcessingWork(db: Database) {
  const orphans = await cleanupExpiredImageProcessingOrphans(db, 100);
  return {
    orphans,
    // Only deletions shrink their own selection; republished wakeups leave
    // their jobs selectable until the queue lands them.
    more: orphans >= 100,
  };
}
