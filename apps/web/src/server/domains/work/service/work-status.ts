import type { WorkStatus } from "@cubby/schemas/work-status";

import type { Database } from "~/server/db";
import { readKernelHealth } from "~/server/domains/work/repo/kernel-diagnostics";
import { countNeedsYou } from "~/server/kernel/api";

export async function readWorkStatus(
  db: Database,
  now: Date,
  memberPartyId: string | null = null,
): Promise<WorkStatus> {
  const [health, needsYouCount] = await Promise.all([
    readKernelHealth(db, now),
    countNeedsYou(db, memberPartyId),
  ]);
  return {
    ...health,
    needsYouCount,
  };
}
