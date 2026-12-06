import type { WorkCauseQueueOutput } from "@cubby/schemas/work-queue";

import { workQueueContract } from "~/contracts/work-queue.contract";
import { withTransactionDatabase } from "~/server/db/helpers/core";
import {
  readKernelDiagnostics,
  retryKernelWork,
} from "~/server/domains/work/repo/kernel-diagnostics";
import {
  listStandingRules,
  removeStandingRule,
} from "~/server/domains/work/repo/standing-rules";
import {
  readRecordWorkQueue,
  readWorkCauses,
} from "~/server/domains/work/service/work-queue-read";
import { readWorkStatus } from "~/server/domains/work/service/work-status";
import { createAppError } from "~/server/errors/app-error";
import { emptyCauseRead } from "~/server/generic/work-queue/repo/work-queue";
import { workRead } from "~/server/generic/work-queue/repo/work-read";
import {
  checkWorkItemConsistency,
  rebuildWorkItems,
  scheduleMachineryPass,
} from "~/server/kernel/api";
import { implementOperationDomain } from "~/server/operation-runtime/operation-domain.server";
import {
  mailboxDiscoveryPass,
  purchaseDiscoveryPass,
} from "~/server/workflows/purchase-discovery-pass";

export const workQueueHandlers = implementOperationDomain(workQueueContract, {
  standingRules: async (context) => {
    const member = await context.currentParty();
    if (!member)
      throw createAppError(
        "HOUSEHOLD_MEMBER_REQUIRED",
        "Standing rules are available to household members.",
      );
    return { rules: await listStandingRules(context.db, member.id) };
  },
  removeStandingRule: async (context, input) => {
    const actor = context.actorContext;
    if (actor.runId || actor.agentId || actor.channel === "system")
      throw createAppError(
        "HOUSEHOLD_MEMBER_REQUIRED",
        "A household member must remove a standing rule directly.",
      );
    const member = await context.currentParty();
    if (!member)
      throw createAppError(
        "HOUSEHOLD_MEMBER_REQUIRED",
        "A household member must remove a standing rule directly.",
      );
    return {
      removed: await removeStandingRule(context.db, actor, member.id, input),
    };
  },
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
        await scheduleMachineryPass(tx, mailboxDiscoveryPass, {
          memberRequested: true,
        });
      return result;
    });
  },
  status: async (context) =>
    readWorkStatus(
      context.db,
      new Date(),
      (await context.currentParty())?.id ?? null,
    ),
  queue: (context, input) =>
    workRead<WorkCauseQueueOutput>(
      context.db,
      async (db) => {
        const read = {
          input,
          memberPartyId: (await context.currentParty())?.id ?? null,
          memberOnly: false,
          excludeUnlinkedAgentWork: true,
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
    ),
  forRecord: async (context, input) =>
    readRecordWorkQueue(context.db, {
      id: input.id,
      memberPartyId: (await context.currentParty())?.id ?? null,
      memberOnly: false,
    }),
  workItemConsistency: (context) => checkWorkItemConsistency(context.db),
  rebuildWorkItems: (context) => rebuildWorkItems(context.db),
});
