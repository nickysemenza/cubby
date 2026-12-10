import type { WorkStatus } from "@cubby/schemas/work-status";

import type { Database } from "~/server/db";
import { countOpenNeedsYouQuestions } from "~/server/domains/needs-you/repo/needs-you";
import { readKernelHealth } from "~/server/domains/work/repo/kernel-diagnostics";

export async function readWorkStatus(
  db: Database,
  now: Date,
  memberPartyId: string | null = null,
): Promise<WorkStatus> {
  const [health, needsYou] = await Promise.all([
    readKernelHealth(db, now),
    countOpenNeedsYouQuestions(db, memberPartyId),
  ]);
  return {
    ...health,
    // Badges count open alerts only; missing facts stay quiet.
    needsYouCount: needsYou.alertCount,
  };
}
