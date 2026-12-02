import type { WorkCauseQueueOutput } from "@cubby/schemas/work-queue";

import { workQueueContract } from "~/contracts/work-queue.contract";
import { withTransactionDatabase } from "~/server/db/helpers/core";
import { withWorkStatementLimit } from "~/server/db/work-read-budget";
import {
  readKernelDiagnostics,
  retryKernelWork,
} from "~/server/domains/work/repo/kernel-diagnostics";
import {
  readRecordWorkQueue,
  readWorkCauses,
} from "~/server/domains/work/service/work-queue-read";
import { readWorkStatus } from "~/server/domains/work/service/work-status";
import { emptyCauseRead } from "~/server/generic/work-queue/repo/work-queue";
import { workRead } from "~/server/generic/work-queue/repo/work-read";
import { startPass } from "~/server/kernel/api";
import { implementOperationDomain } from "~/server/operation-runtime/operation-domain.server";
import {
  mailboxDiscoveryPass,
  purchaseDiscoveryPass,
} from "~/server/workflows/purchase-discovery-pass";

export const workQueueHandlers = implementOperationDomain(workQueueContract, {
  diagnostics: (context) =>
    readKernelDiagnostics(context.db, context.actorContext),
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
  status: async (context) => readWorkStatus(context.db, new Date()),
  queue: (context, input) =>
    withWorkStatementLimit(6, () =>
      workRead<WorkCauseQueueOutput>(
        context.db,
        async (db) => {
          const read = {
            input,
            memberPartyId: (await context.currentParty())?.id ?? null,
            memberOnly: false,
          };
          return readWorkCauses(db, read);
        },
        () => ({
          ...emptyCauseRead(),
          partialReason: "time_budget" as const,
          coverage: {
            incompleteSources: [
              {
                source: input.cause ?? "work-read",
                label: "Work",
                count: null,
                message: "The Work read timed out. Retry this read.",
              },
            ],
          },
        }),
        !input.cause,
      ),
    ),
  forRecord: async (context, input) =>
    readRecordWorkQueue(context.db, {
      id: input.id,
      memberPartyId: (await context.currentParty())?.id ?? null,
      memberOnly: false,
      memberDecision: !context.actorContext.agentId?.startsWith("pi:"),
    }),
});
