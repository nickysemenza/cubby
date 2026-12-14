import type { RunId } from "@cubby/schemas/identifiers";

import type { Database } from "~/server/db/database";

/** Retired under ADR 0036: `RunDO` / `mail.admission-release` pass is replaced by `CronGateDO` slots. */
export async function releaseMailDiscoveryAdmission(
  _tx: Database,
  _mailbox: { ledgerPartyId: string; mailboxId: string; except?: RunId },
): Promise<void> {
  return;
}

/** Retired under ADR 0036: `CronGateDO` tracks mail concurrency slots directly. */
export async function queueMailAdmissionRelease(
  _db: Database,
  _runId: RunId,
): Promise<void> {
  return;
}
