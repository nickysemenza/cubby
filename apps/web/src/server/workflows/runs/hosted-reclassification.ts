import type { RunId } from "@cubby/schemas/identifiers";

import type { Database } from "~/server/db";
import { advanceReclassificationRun } from "~/server/domains/purchase-import/service/gmail/reclassification-run";

export function advanceHostedReclassificationRun(
  db: Database,
  params: { runId: RunId; attempt: number },
) {
  return advanceReclassificationRun(db, params);
}
