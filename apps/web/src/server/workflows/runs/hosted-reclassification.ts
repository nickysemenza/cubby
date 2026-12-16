import type { RunId } from "@cubby/schemas/identifiers";

import { advanceReclassificationRun } from "~/domains/purchase-import/server/service/gmail/reclassification-run";
import type { Database } from "~/server/db";

export function advanceHostedReclassificationRun(
  db: Database,
  params: { runId: RunId; attempt: number },
) {
  return advanceReclassificationRun(db, params);
}
