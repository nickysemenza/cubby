import type { WorkStatus } from "@cubby/schemas/work-status";

import type { Database } from "~/server/db";
import { readKernelHealth } from "~/server/domains/work/repo/kernel-diagnostics";

export function readWorkStatus(db: Database, now: Date): Promise<WorkStatus> {
  return readKernelHealth(db, now);
}
