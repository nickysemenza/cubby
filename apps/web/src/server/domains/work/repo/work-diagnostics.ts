import { sql } from "drizzle-orm";

import type { Database } from "~/server/db";
import {
  selectWorkCandidates,
  type WorkSource,
} from "~/server/generic/work-queue/repo/work-source";

/** One public diagnostic row represents its complete live reason count. */
export const diagnosticWorkCandidates = (
  db: Database,
  source: WorkSource,
  entry: { key: string; name: string; reason: string },
) => ({
  query: selectWorkCandidates(db, source, {
    entity: null,
    id: null,
    key: entry.key,
    name: sql`${entry.name}`,
    reason: entry.reason,
    reasonKeys: [source.id],
    owners: sql`ARRAY[]::uuid[]`,
    shared: true,
  }).from(sql`(SELECT 1) diagnostic`),
});
