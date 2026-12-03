import { runEntityId, type RunId } from "@cubby/schemas/identifiers";
import { MAIL_DISCOVERY_CONNECTION_FAILED } from "@cubby/schemas/mailbox-research";
import { runPurpose, runStatus, runTrigger } from "@cubby/schemas/run-fields";
import { createLogger } from "@cubby/worker-tracing";
import { sql } from "drizzle-orm";
import { z } from "zod";

import type { Database } from "~/server/db";
import { notDeleted } from "~/server/db/helpers/predicates";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import {
  definePass,
  startPass,
  withPassPageTransaction,
  type PassPageTransaction,
} from "~/server/kernel/api";
import { classifyWorkFailure } from "~/server/kernel/failure";
import { isoText } from "~/server/kernel/sql-time";

import { discoverPurchases, recoverMissedWork } from "./catch-up";
import { reconcileRunPasses } from "./runs/reconcile-pass";

const log = createLogger("catch-up");
const PURCHASE_CENSUS_RESTART_FLOOR_MS = 15 * 60_000;
const mailConnectionRecovery = z.object({
  recoveryRunId: runEntityId,
  attempt: z.number().int().nonnegative(),
  retryAt: z.iso.datetime(),
});

export const agentAdmissionPass = definePass({
  name: "agent-work.admission",
  resultCursorField: "waitingFor",
  activeStart: "restart",
  restartFloorMs: PURCHASE_CENSUS_RESTART_FLOOR_MS,
  async run(db) {
    const { applyProvenSourceOrderReviews } =
      await import("~/server/domains/purchase-import/repo/reconciliation");
    const applied = await applyProvenSourceOrderReviews(db).catch((error) => {
      // The original gaps stay open if a fresh proof cannot be applied.
      log.warn("Automatic source approval deferred", {
        errorType: error instanceof Error ? error.name : "unknown",
      });
      return 0;
    });
    if (applied)
      return {
        cursor: { waitingFor: "Applied source-backed order approvals" },
        done: false,
      };
    const { admitAgentWork } =
      await import("~/server/domains/run/operations/agent-work");
    const { reason, at } = await admitAgentWork(db);
    log.info("Agent work admission", {
      reason,
      nextEligibleAt: at?.toISOString(),
    });
    return {
      cursor: { waitingFor: reason },
      done: !at,
      ...(at && { availableAt: at }),
    };
  },
});

/** One bounded admission page; domain repositories retain eligibility and evidence. */
export const purchaseDiscoveryPass = definePass({
  name: "purchase.discovery",
  activeStart: "restart",
  restartFloorMs: PURCHASE_CENSUS_RESTART_FLOOR_MS,
  async run(db, raw, claim) {
    await recoverMissedWork(db);
    return discoverPurchases(db, raw, claim);
  },
});

/** Mailbox admission is independent of either retained census cursor. */
export const mailboxDiscoveryPass = definePass({
  name: "purchase.mailbox-discovery",
  activeStart: "restart",
  async run(db, cursor, claim) {
    const pageTransaction: PassPageTransaction = (work) =>
      withPassPageTransaction(db, work, claim);
    const recovery = mailConnectionRecovery.safeParse(cursor).data;
    if (recovery) {
      const { relaunchMailDiscovery } = await import("./runs/lifecycle");
      const { recoveryRunId, attempt, retryAt } = recovery;
      if (Date.parse(retryAt) > Date.now())
        return { cursor, done: false, availableAt: new Date(retryAt) };
      try {
        await pageTransaction((tx) =>
          relaunchMailDiscovery(tx, recoveryRunId, attempt, (db) =>
            claim.fence(db),
          ),
        );
      } catch (error) {
        if (classifyWorkFailure(error).kind !== "transient") throw error;
        return {
          cursor,
          done: false,
          availableAt: new Date(Date.now() + 15_000),
          waitCause: "provider_capacity",
        };
      }
      return { cursor, done: true };
    }
    const { gmailOAuthConfigured } =
      await import("~/server/domains/purchase-import/repo/gmail/provider");
    if (gmailOAuthConfigured()) {
      const { mailConnectionRecoveryAt } = await import("./runs/lifecycle");
      // Terminal Runs from before recovery scheduling have no keyed Pass.
      await pageTransaction(async (tx) => {
        const pending = await repositoryQueries(tx).execute<{
          id: string;
          attempt: number;
          endedAt: string;
        }>(sql`
          SELECT r.id, (r.progress->>'attempt')::int AS attempt, ${isoText(sql`r."endedAt"`)} AS "endedAt"
          FROM "Run" r
          WHERE r.purpose = ${runPurpose.enum.mail_discovery} AND r.trigger = ${runTrigger.enum.scheduled} AND r.status = ${runStatus.enum.failed}
            AND r."failureCode" = ${MAIL_DISCOVERY_CONNECTION_FAILED}
            AND ${notDeleted("r")} AND r."retiredAt" IS NULL AND r."endedAt" IS NOT NULL
            AND NOT EXISTS (SELECT 1 FROM "Pass" p
              WHERE p.name = ${mailboxDiscoveryPass.name} AND p.key = r.id::text)
          LIMIT 32`);
        for (const row of pending.rows)
          await scheduleMailConnectionRecovery(
            tx,
            runEntityId.parse(row.id),
            row.attempt,
            mailConnectionRecoveryAt(new Date(row.endedAt)),
          );
      });
      // Project terminal execution before checking the mailbox admission slot.
      await reconcileRunPasses(db, pageTransaction);
      const { startMailDiscovery } =
        await import("~/server/domains/purchase-import/operations/gmail/discovery");
      const mail = await startMailDiscovery(db, { pageTransaction });
      log.info("purchase discovery", {
        mailPassesStarted: mail.started,
        mailPassesRunning: mail.running,
      });
    }
    return { cursor, done: true };
  },
});

export const scheduleMailConnectionRecovery = (
  db: Database,
  runId: RunId,
  attempt: number,
  availableAt: Date,
) =>
  startPass(db, mailboxDiscoveryPass, {
    key: runId,
    runId,
    availableAt,
    cursor: {
      recoveryRunId: runId,
      attempt,
      retryAt: availableAt.toISOString(),
    },
  });
