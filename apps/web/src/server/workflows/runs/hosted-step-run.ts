import type { RunId } from "@cubby/schemas/identifiers";

import type { RunRow } from "~/domains/run/server/repo/ai-work-state";
import { advanceStepRun } from "~/domains/run/server/service/step-run";
import type { Database } from "~/server/db";

export function advanceHostedStepRun(
  db: Database,
  params: { runId: RunId; attempt: number },
  liveOwner?: RunRow,
) {
  return advanceStepRun(db, params, undefined, liveOwner);
}
