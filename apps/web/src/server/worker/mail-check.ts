import { sql } from "drizzle-orm";

import type { Database } from "~/server/db/database";
import {
  repositoryQueries,
  repositoryTransactionDatabase,
} from "~/server/db/repository-access.boundary";
import { readAutomaticAiStop } from "~/server/domains/run/repo/automatic-ai-stop";
import { requestDerivedRebuild } from "~/server/generic/derived/repo/rebuild";
import { NEEDS_YOU_DECIDE, startPass } from "~/server/kernel/api";
import { releaseParkedProbes } from "~/server/kernel/claim";
import { wakeAfterCommit } from "~/server/kernel/wake";
import {
  agentAdmissionPass,
  mailboxDiscoveryPass,
  purchaseDiscoveryPass,
} from "~/server/workflows/purchase-discovery-pass";
import { retentionPass } from "~/server/workflows/retention-pass";
import { runsReconcilePass } from "~/server/workflows/runs/reconcile-pass";

export function startMailCheck(db: Database, key: string): Promise<boolean> {
  return repositoryTransactionDatabase(db, async (tx) => {
    const recorded = await repositoryQueries(tx).execute<{ key: string }>(sql`
      INSERT INTO "Pass" (name, key, cursor, "availableAt", "doneAt")
      VALUES ('mail.check', ${key}, 'null'::jsonb, now(), now())
      ON CONFLICT (name, key) DO NOTHING RETURNING key`);
    if (!recorded.rows.length) return false;
    await releaseParkedProbes(
      tx,
      (await readAutomaticAiStop(tx))
        ? ["configuration", "rendition", "sweep_turn"]
        : ["configuration", "rendition", "stopped", "sweep_turn"],
    );
    await startPass(tx, agentAdmissionPass, { revive: true });
    await startPass(tx, mailboxDiscoveryPass);
    const morningKey = key.slice(0, -2) + "07";
    const firstCheck =
      key === morningKey ||
      !(
        await repositoryQueries(tx).execute<{ key: string }>(sql`
      SELECT key FROM "Pass" WHERE name = 'mail.check' AND key = ${morningKey}`)
      ).rows.length;
    if (firstCheck) {
      for (const pass of [runsReconcilePass, retentionPass])
        await startPass(tx, pass, { revive: true });
      for (const pass of [
        NEEDS_YOU_DECIDE,
        purchaseDiscoveryPass,
        "email.purchase-discovery",
      ])
        await startPass(tx, pass);
      await requestDerivedRebuild(tx, { force: false });
    }
    await wakeAfterCommit(tx, { routine: true });
    return true;
  });
}
