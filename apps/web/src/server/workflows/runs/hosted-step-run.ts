import type { RunId } from "@cubby/schemas/identifiers";

import type { Database } from "~/server/db";
import type { RunRow } from "~/server/domains/run/repo/ai-work-state";
import { advanceStepRun } from "~/server/domains/run/service/step-run";

export function advanceHostedStepRun(
  db: Database,
  params: { runId: RunId; attempt: number },
  liveOwner?: RunRow,
) {
  return advanceStepRun(db, params, undefined, liveOwner);
}
