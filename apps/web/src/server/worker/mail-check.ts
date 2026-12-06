import { systemActor } from "@cubby/schemas/context";
import * as Sentry from "@sentry/cloudflare";

import type { Database } from "~/server/db/database";
import { repositoryTransactionDatabase } from "~/server/db/repository-access.boundary";
import { shopSyncPass } from "~/server/domains/shop/operations/sync";
import { requestDerivedRebuild } from "~/server/generic/derived/repo/rebuild";
import {
  EMBEDDING_SYNC_KEY,
  embeddingSyncPass,
  photoEmbeddingSyncPass,
} from "~/server/generic/embedding/module";
import { scheduleMachineryPass } from "~/server/kernel/api";
import { releaseParkedProbes } from "~/server/kernel/claim";
import type { Claim } from "~/server/kernel/define";
import { recheckCausePass } from "~/server/kernel/recheck-cause";
import { wakeAfterCommit } from "~/server/kernel/wake";
import { retryDoCall } from "~/server/lib/do-retry";
import { getHouseholdMachineryStub } from "~/server/machinery/client";
import type { ScheduleStateSnapshot } from "~/server/machinery/household/rpc";
import {
  mailboxDiscoveryPass,
  purchaseDiscoveryPass,
  recordedOrderHistoryPass,
} from "~/server/workflows/purchase-discovery-pass";
import { retentionPass } from "~/server/workflows/retention-pass";
import { hostedTurnRetirementPass } from "~/server/workflows/runs/hosted-turn-retirement-pass";

type MailCheck =
  | { day: string; scheduledKey: string }
  | { day: string; claim: Claim; admitted: (tx: Database) => Promise<void> };

/**
 * Explicit-drain and member mail-check admission helper. Scheduled daytime
 * slots are admitted directly by `HouseholdMachineryDO.admitDaytimeSlot`.
 */
export async function startMailCheck(db: Database, check: MailCheck) {
  const scheduled = "scheduledKey" in check;
  const { launchMaintenanceRun } =
    await import("~/server/domains/maintenance/service/maintenance.service");
  const launch = (tx: Database) =>
    launchMaintenanceRun(tx, systemActor(), { householdDate: check.day });
  const explicitUpkeep =
    "claim" in check ? await check.claim.fenced(launch) : null;

  const stub = getHouseholdMachineryStub();
  const scheduleSnapshot: ScheduleStateSnapshot | null = stub
    ? await retryDoCall(
        async (): Promise<ScheduleStateSnapshot> => stub.scheduleState(),
        { maxAttempts: 2 },
      ).catch(() => null)
    : null;
  const alreadyCheckedSlot =
    scheduled &&
    scheduleSnapshot?.lastMailCheckSlot !== null &&
    scheduleSnapshot?.lastMailCheckSlot !== undefined &&
    scheduleSnapshot.lastMailCheckSlot >= check.scheduledKey;
  const upkeepAlreadyDoneToday =
    scheduleSnapshot?.lastUpkeepDay !== null &&
    scheduleSnapshot?.lastUpkeepDay !== undefined &&
    scheduleSnapshot.lastUpkeepDay >= check.day;

  const { started, daily } = await repositoryTransactionDatabase(
    db,
    async (tx) => {
      if ("claim" in check) await check.claim.fence(tx);
      const started = !alreadyCheckedSlot;
      const daily = !upkeepAlreadyDoneToday;
      if (started) {
        if (scheduled) {
          await releaseParkedProbes(tx, [
            "configuration",
            "rendition",
            "sweep_turn",
          ]);
          await scheduleMachineryPass(tx, shopSyncPass, { revive: true });
        }
        await scheduleMachineryPass(tx, mailboxDiscoveryPass);
        if (scheduled) {
          await scheduleMachineryPass(tx, recordedOrderHistoryPass, {
            revive: true,
          });
        }
      }
      if (daily) {
        for (const pass of [
          hostedTurnRetirementPass,
          retentionPass,
          recheckCausePass,
        ]) {
          await scheduleMachineryPass(tx, pass, { revive: true });
        }
        await scheduleMachineryPass(tx, purchaseDiscoveryPass);
        for (const pass of [embeddingSyncPass, photoEmbeddingSyncPass]) {
          await scheduleMachineryPass(tx, pass, {
            key: EMBEDDING_SYNC_KEY,
            revive: true,
          });
        }
        await requestDerivedRebuild(tx, { force: false });
      }
      if ("admitted" in check) await check.admitted(tx);
      if (started) await wakeAfterCommit(tx, { routine: true });
      return { started, daily };
    },
  );

  if (scheduled && started) {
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
