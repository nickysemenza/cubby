import type { RunId } from "@cubby/schemas/identifiers";

import type { Database } from "~/server/db";
import {
  advanceMailDiscoveryPage,
  continueMailDiscovery,
} from "~/server/domains/purchase-import/operations/gmail/discovery";

export function advanceHostedMailDiscoveryPage(
  db: Database,
  params: { runId: RunId; attempt: number; purpose: "mail_discovery" },
  cursor: Parameters<typeof advanceMailDiscoveryPage>[2],
  options?: { signal?: AbortSignal },
) {
  return advanceMailDiscoveryPage(db, params, cursor, options);
}

export function continueHostedMailDiscovery(
  db: Database,
  params: { runId: RunId; attempt: number; purpose: "mail_discovery" },
) {
  return continueMailDiscovery(db, params);
}
