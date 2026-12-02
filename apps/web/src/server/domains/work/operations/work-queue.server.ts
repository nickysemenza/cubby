import { workQueueContract } from "~/contracts/work-queue.contract";
import { withTransactionDatabase } from "~/server/db/helpers/core";
import {
  readKernelDiagnostics,
  retryKernelWork,
} from "~/server/domains/work/repo/kernel-diagnostics";
import {
  readRecordWorkQueue,
  readWorkQueue,
} from "~/server/domains/work/service/work-queue-read";
import { readWorkStatus } from "~/server/domains/work/service/work-status";
import { workReadTransaction } from "~/server/generic/work-queue/repo/work-read-transaction";
import { startPass } from "~/server/kernel/api";
import { implementOperationDomain } from "~/server/operation-runtime/operation-domain.server";
import {
  mailboxDiscoveryPass,
  purchaseDiscoveryPass,
} from "~/server/workflows/purchase-discovery-pass";

export const workQueueHandlers = implementOperationDomain(workQueueContract, {
  diagnostics: (context, input) =>
    workReadTransaction(context.db, (db) =>
      readKernelDiagnostics(db, context.actorContext, input),
    ),
  retry: (context, input) => {
    if (
      input.type !== "pass" ||
      input.kind !== purchaseDiscoveryPass.name ||
      input.key !== "default"
    )
      return retryKernelWork(context.db, input, context.actorContext);
    return withTransactionDatabase(context.db, async (tx) => {
      const result = await retryKernelWork(tx, input, context.actorContext);
      if (result.retried)
        await startPass(tx, mailboxDiscoveryPass, { memberRequested: true });
      return result;
    });
  },
  status: (context) => readWorkStatus(context.db, new Date()),
  // Browser-only source projection; MCP reads machinery.needsYou.
  queue: (context, input) =>
    workReadTransaction(context.db, async (db) =>
      readWorkQueue(db, {
        input,
        memberPartyId: (await context.currentParty(db))?.id ?? null,
        memberOnly: false,
      }),
    ),
  forRecord: (context, input) =>
    workReadTransaction(context.db, async (db) =>
      readRecordWorkQueue(db, {
        ...input,
        limit: input.limit ?? 25,
        memberPartyId: (await context.currentParty(db))?.id ?? null,
        memberOnly: false,
        memberDecision: !context.actorContext.agentId?.startsWith("pi:"),
      }),
    ),
});
