import { systemActor } from "@cubby/schemas/context";
import { getErrorMessage } from "@cubby/shared";
import { createLogger } from "@cubby/worker-tracing";
import * as Sentry from "@sentry/cloudflare";
import { z } from "zod";

import { householdLocalDate } from "~/lib/household-date";
import { resumeFundingPausedRuns } from "~/server/ai/funding-wait";
import { launchMaintenanceRun } from "~/server/domains/maintenance/service/maintenance.service";
import { pruneOrphanedOAuthClients } from "~/server/http/oauth/oauth-consent";
import { definePass } from "~/server/kernel/api";
import { releaseParkedProbes } from "~/server/kernel/claim";

import { reconcileOrphanedHostedRuns } from "./catch-up";

const log = createLogger("scheduled-actions");

const ORPHANED_OAUTH_CLIENT_MIN_AGE_MS = 24 * 60 * 60 * 1000;
const EARLIER_MAINTENANCE_RETRY_MS = 60 * 60 * 1000;

const PROBE_RELEASE_PASS = "probe.release";
const FUNDING_RESUME_PASS = "funding.resume";
const OAUTH_PRUNE_PASS = "oauth.prune";
const DAILY_MAINTENANCE_PASS = "daily.maintenance";

const dailyMaintenanceCursorSchema = z
  .object({
    householdDate: z.string().min(1).optional(),
  })
  .nullable();

/** Release daytime parked probes in Postgres and HouseholdMachineryDO. */
export const probeReleasePass = definePass({
  name: PROBE_RELEASE_PASS,
  async run(db) {
    await releaseParkedProbes(db, ["configuration", "rendition", "sweep_turn"]);
    try {
      await reconcileOrphanedHostedRuns(db);
    } catch (error) {
      log.warn("probe_release_orphan_hosted_run_reconcile_failed", {
        error: getErrorMessage(error),
      });
    }
    return { done: true, cursor: null };
  },
});

/** Resume Runs and passes paused for AI funding windows once due. */
export const fundingResumePass = definePass({
  name: FUNDING_RESUME_PASS,
  async run(db) {
    await resumeFundingPausedRuns(db);
    return { done: true, cursor: null };
  },
});

/** Best-effort sweep of self-registered OAuth clients that never reached consent. */
export const oauthPrunePass = definePass({
  name: OAUTH_PRUNE_PASS,
  async run(db) {
    try {
      const { deleted } = await pruneOrphanedOAuthClients(db, {
        createdBefore: new Date(Date.now() - ORPHANED_OAUTH_CLIENT_MIN_AGE_MS),
      });
      if (deleted.length > 0) {
        log.info("pruned abandoned OAuth client registrations", {
          count: deleted.length,
        });
      }
    } catch (error) {
      log.warn("abandoned OAuth client prune failed", {
        error: getErrorMessage(error),
      });
    }
    return { done: true, cursor: null };
  },
});

/** Launch the household's daily maintenance Run under Sentry Cron monitoring. */
export const dailyMaintenancePass = definePass({
  name: DAILY_MAINTENANCE_PASS,
  async run(db, raw) {
    const parsed = dailyMaintenanceCursorSchema.safeParse(raw);
    const householdDate =
      (parsed.success ? parsed.data?.householdDate : undefined) ??
      householdLocalDate(new Date());
    const result = await Sentry.withMonitor(
      "daily-maintenance",
      () => launchMaintenanceRun(db, systemActor(), { householdDate }),
      {
        schedule: { type: "interval", value: 1, unit: "day" },
        checkinMargin: 25 * 60,
        maxRuntime: 30,
        failureIssueThreshold: 1,
        recoveryThreshold: 1,
      },
    );
    if (result.waitingForEarlierPass) {
      return {
        done: false,
        cursor: { householdDate },
        availableAt: new Date(Date.now() + EARLIER_MAINTENANCE_RETRY_MS),
        waitCause: "in_flight",
      };
    }
    return { done: true, cursor: null };
  },
});
