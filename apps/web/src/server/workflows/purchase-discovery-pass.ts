import { runEntityId } from "@cubby/schemas/identifiers";
import { createLogger } from "@cubby/worker-tracing";
import { z } from "zod";

import { readMailImportSettings } from "~/server/domains/purchase-import/repo/mail-import-settings";
import {
  definePass,
  withPassPageTransaction,
  type PassPageTransaction,
} from "~/server/kernel/api";

import { discoverPurchases, recoverMissedWork } from "./catch-up";
import { reconcileRunPasses } from "./runs/reconcile-pass";

const log = createLogger("catch-up");
const PURCHASE_CENSUS_RESTART_FLOOR_MS = 15 * 60_000;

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
    const { gmailOAuthConfigured } =
      await import("~/server/domains/purchase-import/repo/gmail/provider");
    if (gmailOAuthConfigured()) {
      const pageTransaction: PassPageTransaction = (work) =>
        withPassPageTransaction(db, work, claim);
      const historyEnabled = Boolean(
        (await pageTransaction(readMailImportSettings)).historyEnabledAt,
      );
      // Resolve terminal execution before checking for history admission.
      if (historyEnabled) await reconcileRunPasses(db, pageTransaction);
      const { startMailDiscovery, reconcileHistoricalMailDiscovery } =
        await import("~/server/domains/purchase-import/operations/gmail/discovery");
      const after = z.object({ historyAfter: runEntityId }).safeParse(cursor)
        .data?.historyAfter;
      const historyAfter = await reconcileHistoricalMailDiscovery(
        db,
        pageTransaction,
        { after, historyEnabled },
      );
      if (historyAfter) return { cursor: { historyAfter }, done: false };
      if (!historyEnabled) await reconcileRunPasses(db, pageTransaction);
      const mail = await startMailDiscovery(db, { pageTransaction });
      log.info("purchase discovery", {
        mailPassesStarted: mail.started,
        mailPassesRunning: mail.running,
      });
    }
    return { cursor, done: true };
  },
});
