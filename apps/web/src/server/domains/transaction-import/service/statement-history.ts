import { admitModel } from "~/server/ai/model-asks";
import { STATEMENT_HISTORY_FEATURE } from "~/server/ai/policy/features";
import type { Database } from "~/server/db";
import { statementAsks } from "~/server/domains/financial-transaction/service/purchase-asks";
import {
  CLASSIFY_HISTORY,
  historyHead,
  historyWindowUsage,
  historyScanPass,
  readHistoryHead,
} from "~/server/domains/transaction-import/repo/statement-history";
import {
  definePass,
  readAskAnswer,
  withAsk,
  reconcileNow,
} from "~/server/kernel/api";
import { admittingWorkWindow } from "~/server/kernel/work-window";

const MAX_PER_WINDOW = 32;
export const historyPasses = [
  historyScanPass,
  definePass({
    name: CLASSIFY_HISTORY,
    window: "routine",
    gate: "queued",
    claimLimit: { partition: CLASSIFY_HISTORY, slots: 1 },
    async run(db: Database, cursor, claim) {
      const head = historyHead.parse(cursor);
      const row = await readHistoryHead(db, head);
      if (!row) return { done: true, cursor };
      const kind = statementAsks.historyAsk;
      const input = statementAsks.historyInput(
        row.observation,
        row.identity.kind,
      );
      if (!(await readAskAnswer(db, kind, input))) {
        const window = await admittingWorkWindow();
        if (!window) return { done: false, cursor };
        if (
          (await historyWindowUsage(db, kind.feature, window.start)) >=
          MAX_PER_WINDOW
        )
          return { done: false, cursor, availableAt: window.end };
        await admitModel(db, STATEMENT_HISTORY_FEATURE.tier, undefined, true);
        if (claim.windowClosed?.() || Date.now() >= window.admitUntil.getTime())
          return { done: false, cursor };
        await withAsk(db, kind, input, {
          pass: { name: CLASSIFY_HISTORY, key: head.observationId },
        });
      }
      await claim.fenced(async (tx) => {
        await reconcileNow(tx, [{ kind: "bankEvent", key: head.occurrenceId }]);
      });
      return { done: true, cursor };
    },
  }),
];
