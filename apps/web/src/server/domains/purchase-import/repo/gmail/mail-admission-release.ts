import type { RunId } from "@cubby/schemas/identifiers";
import type { z } from "zod";

import type { Database } from "~/server/db/database";

/** Retired under ADR 0036: `RunDO` / `mail.admission-release` pass is replaced by `CronGateDO` slots. */
export async function releaseMailDiscoveryAdmission(
  _tx: Database,
  _mailbox: { ledgerPartyId: string; mailboxId: string; except?: RunId },
): Promise<void> {
  return;
}

/** No-op pass descriptor kept structurally compatible until `kernel-passes.ts` is deleted. */
export const mailAdmissionReleasePass = {
  type: "pass" as const,
  continuation: true as const,
  ephemeral: true as const,
  name: "mail.admission-release",
  activeStart: "restart" as const,
  async run(_db: Database, _cursor: z.JSONType | null) {
    return { cursor: null, done: true as const };
  },
};

/** Retired under ADR 0036: `CronGateDO` tracks mail concurrency slots directly. */
export async function queueMailAdmissionRelease(
  _db: Database,
  _runId: RunId,
): Promise<void> {
  return;
}
