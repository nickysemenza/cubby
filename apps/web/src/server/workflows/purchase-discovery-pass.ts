import { runEntityId } from "@cubby/schemas/identifiers";
import { createLogger } from "@cubby/worker-tracing";
import { z } from "zod";

import { snapUnsettledForeignPurchasesFx } from "~/server/domains/fx/repo/fx-snap";
import {
  startMailDiscovery,
  reconcileHistoricalMailDiscovery,
} from "~/server/domains/purchase-import/operations/gmail/discovery";
import { gmailOAuthConfigured } from "~/server/domains/purchase-import/repo/gmail/provider";
import { readMailImportSettings } from "~/server/domains/purchase-import/repo/mail-import-settings";
import { keepRecordedOrderReviewPage } from "~/server/domains/purchase-import/repo/reconciliation-publication";
import { admitRetainedMailClassification } from "~/server/domains/purchase-import/service/gmail/retained-classification-admission";
import {
  withPassPageTransaction,
  type PassPageTransaction,
} from "~/server/kernel/api";
import { definePass, type PassResult } from "~/server/kernel/declare";

import { discoverPurchases } from "./catch-up";
import {
  MAILBOX_DISCOVERY_PASS,
  PURCHASE_DISCOVERY_PASS,
  RECORDED_ORDER_HISTORY_PASS,
} from "./pass-names";

const log = createLogger("catch-up");
const PURCHASE_CENSUS_RESTART_FLOOR_MS = 24 * 60 * 60_000;

/** Review retained findings in bounded pages on routine wakes. */
export const recordedOrderHistoryPass = definePass({
  name: RECORDED_ORDER_HISTORY_PASS,
  resultCursorField: "waitingFor",
  activeStart: "restart",
  async run(db, raw, claim): Promise<PassResult> {
    const after = z.object({ after: z.uuid() }).safeParse(raw).data?.after;
    if (!after) await snapUnsettledForeignPurchasesFx(db);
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
  name: PURCHASE_DISCOVERY_PASS,
  activeStart: "restart",
  restartFloorMs: PURCHASE_CENSUS_RESTART_FLOOR_MS,
  async run(db, raw, claim) {
    await admitRetainedMailClassification(db, claim.fenced);
    return discoverPurchases(db, raw, claim);
  },
});

/** Mailbox admission is independent of either retained census cursor. */
export const mailboxDiscoveryPass = definePass({
  name: MAILBOX_DISCOVERY_PASS,
  activeStart: "restart",
  async run(db, cursor, claim) {
    if (gmailOAuthConfigured()) {
      const pageTransaction: PassPageTransaction = (work) =>
        withPassPageTransaction(db, work, claim);
      const historyEnabled = Boolean(
        (await pageTransaction(readMailImportSettings)).historyEnabledAt,
      );
      const after = z.object({ historyAfter: runEntityId }).safeParse(cursor)
        .data?.historyAfter;
      const historyAfter = await reconcileHistoricalMailDiscovery(
        db,
        pageTransaction,
        { after, historyEnabled },
      );
      if (historyAfter) return { cursor: { historyAfter }, done: false };
      const mail = await startMailDiscovery(db, {
        pageTransaction,
        skipZeroWorkNewMail: true,
      });
      log.info("purchase discovery", {
        mailPassesStarted: mail.started,
        mailPassesRunning: mail.running,
      });
    }
    return { cursor, done: true };
  },
});
