import type { WorkStatus } from "@cubby/schemas/work-status";

import { countOpenNeedsYouQuestions } from "~/domains/needs-you/server/repo/needs-you";
import { readKernelHealth } from "~/domains/work/server/repo/kernel-diagnostics";
import type { Database } from "~/server/db";

export async function readWorkStatus(
  db: Database,
  now: Date,
  memberPartyId: string | null = null,
  directMember = false,
): Promise<WorkStatus> {
  const [health, needsYou] = await Promise.all([
    readKernelHealth(db, now),
    countOpenNeedsYouQuestions(db, memberPartyId, null, directMember).catch(
      () => null,
    ),
  ]);
  return {
    ...health,
    alertCount: needsYou?.alertCount ?? null,
    needsYouCount: needsYou?.totalCount ?? null,
  };
}
