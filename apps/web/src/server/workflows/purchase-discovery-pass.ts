import { createLogger } from "@cubby/worker-tracing";

import {
  definePass,
  startPass,
  withPassPageTransaction,
  type PassPageTransaction,
} from "~/server/kernel/api";

import { discoverPurchases, recoverMissedWork } from "./catch-up";
import { reconcileRunPasses } from "./runs/reconcile-pass";

const log = createLogger("catch-up");
const PURCHASE_CENSUS_RESTART_FLOOR_MS = 15 * 60_000;

export const agentAdmissionPass = definePass({
  name: "agent-work.admission",
  activeStart: "restart",
  async run(db) {
    const { admitAgentWork } =
      await import("~/server/domains/run/operations/agent-work");
    const at = await admitAgentWork(db);
    return at
      ? {
          cursor: {
            waitingFor: "Complete Agent work cause counts and record pages",
          },
          done: false,
          availableAt: at,
        }
      : { cursor: null, done: true };
  },
});

/** One bounded admission page; domain repositories retain eligibility and evidence. */
export const purchaseDiscoveryPass = definePass({
  name: "purchase.discovery",
  activeStart: "restart",
  restartFloorMs: PURCHASE_CENSUS_RESTART_FLOOR_MS,
  async run(db, raw, claim) {
    await recoverMissedWork(db);
    const page = await discoverPurchases(db, raw, claim);
    if (page.done) await startPass(db, agentAdmissionPass);
    return page;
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
