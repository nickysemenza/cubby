import { systemActor } from "@cubby/schemas/context";
import * as Sentry from "@sentry/cloudflare";
import { sql } from "drizzle-orm";

import type { Database } from "~/server/db/database";
import {
  repositoryQueries,
  repositoryTransactionDatabase,
} from "~/server/db/repository-access.boundary";
import { shopSyncPass } from "~/server/domains/shop/operations/sync";
import { requestDerivedRebuild } from "~/server/generic/derived/repo/rebuild";
import {
  EMBEDDING_SYNC_KEY,
  embeddingSyncPass,
  photoEmbeddingSyncPass,
} from "~/server/generic/embedding/module";
import { startPass } from "~/server/kernel/api";
import { releaseParkedProbes } from "~/server/kernel/claim";
import type { Claim } from "~/server/kernel/define";
import { recheckCausePass } from "~/server/kernel/recheck-cause";
import { wakeAfterCommit } from "~/server/kernel/wake";
import {
  mailboxDiscoveryPass,
  purchaseDiscoveryPass,
  recordedOrderHistoryPass,
} from "~/server/workflows/purchase-discovery-pass";
import { retentionPass } from "~/server/workflows/retention-pass";
import { hostedTurnRetirementPass } from "~/server/workflows/runs/hosted-turn-retirement-pass";
import { runsReconcilePass } from "~/server/workflows/runs/reconcile-pass";

async function recordCheck(tx: Database, key: string): Promise<boolean> {
  const recorded = await repositoryQueries(tx).execute<{ key: string }>(sql`
    INSERT INTO "Pass" (name, key, cursor, "availableAt", "doneAt")
    VALUES ('mail.check', ${key}, 'null'::jsonb, now(), now())
    ON CONFLICT (name, key) DO NOTHING RETURNING key`);
  return recorded.rows.length > 0;
}

type MailCheck =
  | { day: string; scheduledKey: string }
  | { day: string; claim: Claim; admitted: (tx: Database) => Promise<void> };

/** The same admission serves a scheduled check and one explicit drain. */
export async function startMailCheck(db: Database, check: MailCheck) {
  const scheduled = "scheduledKey" in check;
  const morningKey = check.day + "/07";
  const { launchMaintenanceRun } =
    await import("~/server/domains/maintenance/service/maintenance.service");
  const launch = (tx: Database) =>
    launchMaintenanceRun(tx, systemActor(), { householdDate: check.day });
  const explicitUpkeep =
    "claim" in check ? await check.claim.fenced(launch) : null;
  const { started, daily } = await repositoryTransactionDatabase(
    db,
    async (tx) => {
      if ("claim" in check) await check.claim.fence(tx);
      const previous = await repositoryQueries(tx).execute<{ key: string }>(sql`
        SELECT key FROM "Pass" WHERE name='mail.check'
          AND key IN (${morningKey}, ${check.day + "/19"})`);
      const daily =
        !scheduled ||
        check.scheduledKey === morningKey ||
        !previous.rows.some(({ key }) => key === morningKey);
      const started = scheduled
        ? await recordCheck(tx, check.scheduledKey)
        : true;
      if (started) {
        if (scheduled)
          await releaseParkedProbes(tx, [
            "configuration",
            "rendition",
            "sweep_turn",
          ]);
        if (scheduled) await startPass(tx, shopSyncPass, { revive: true });
        await startPass(tx, mailboxDiscoveryPass);
        if (scheduled)
          await startPass(tx, recordedOrderHistoryPass, { revive: true });
      }
      if (
        daily &&
        !previous.rows.length &&
        (await recordCheck(tx, check.day + "/upkeep"))
      ) {
        for (const pass of [
          runsReconcilePass,
          hostedTurnRetirementPass,
          retentionPass,
          recheckCausePass,
        ])
          await startPass(tx, pass, { revive: true });
        await startPass(tx, purchaseDiscoveryPass);
        for (const pass of [embeddingSyncPass, photoEmbeddingSyncPass])
          await startPass(tx, pass, { key: EMBEDDING_SYNC_KEY, revive: true });
        await requestDerivedRebuild(tx, { force: false });
      }
      if ("admitted" in check) await check.admitted(tx);
      if (started) await wakeAfterCommit(tx, { routine: true });
      return { started, daily };
    },
  );

  // Recover after the admission transaction and before the schedule is acknowledged.
  // A retry can find the mail receipt already filed.
  if (scheduled) {
    const { resumeFundingPausedRuns } =
      await import("~/server/ai/funding-wait");
    await resumeFundingPausedRuns(db);
  }

  const maintenance = daily
    ? scheduled
      ? await Sentry.withMonitor("daily-maintenance", () => launch(db), {
          schedule: { type: "interval", value: 1, unit: "day" },
          checkinMargin: 25 * 60,
          maxRuntime: 30,
          failureIssueThreshold: 1,
          recoveryThreshold: 1,
        })
      : explicitUpkeep
    : null;
  return { started, waitingForEarlierPass: maintenance?.waitingForEarlierPass };
}
