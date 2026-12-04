import { runEntityId } from "@cubby/schemas/identifiers";
import { createLogger } from "@cubby/worker-tracing";
import { z } from "zod";

import { readMailImportSettings } from "~/server/domains/purchase-import/repo/mail-import-settings";
import {
  definePass,
  withPassPageTransaction,
  type PassPageTransaction,
  type PassResult,
} from "~/server/kernel/api";

import { discoverPurchases, recoverMissedWork } from "./catch-up";
import { reconcileRunPasses } from "./runs/reconcile-pass";

const log = createLogger("catch-up");
const PURCHASE_CENSUS_RESTART_FLOOR_MS = 15 * 60_000;

/** Review retained findings in bounded pages on routine wakes. */
export const recordedOrderHistoryPass = definePass({
  name: "purchase.recorded-order-history",
  resultCursorField: "waitingFor",
  activeStart: "restart",
  async run(db, raw, claim): Promise<PassResult> {
    const after = z.object({ after: z.uuid() }).safeParse(raw).data?.after;
    const { keepRecordedOrderReviewPage } =
      await import("~/server/domains/purchase-import/repo/reconciliation-publication");
    const next = await keepRecordedOrderReviewPage(db, after, claim.fenced);
    return next
      ? { cursor: { after: next }, done: false }
      : {
          cursor: { waitingFor: "Waiting for new retained order evidence" },
          done: true,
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
    const { admitRetainedMailClassification } =
      await import("~/server/domains/purchase-import/service/gmail/retained-classification-admission");
    await admitRetainedMailClassification(db, claim.fenced);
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
