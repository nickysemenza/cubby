import type { RunId } from "@cubby/schemas/identifiers";

import { advanceMailDiscoveryPage } from "~/domains/purchase-import/server/operations/gmail/discovery";
import type { Database } from "~/server/db";

export function advanceHostedMailDiscoveryPage(
  db: Database,
  params: { runId: RunId; attempt: number; purpose: "mail_discovery" },
  cursor: Parameters<typeof advanceMailDiscoveryPage>[2],
  options?: { signal?: AbortSignal },
) {
  return advanceMailDiscoveryPage(db, params, cursor, options);
}
