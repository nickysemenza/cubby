import { readNeedsYouForRecord } from "~/domains/needs-you/server/repo/read-needs-you";
import {
  readProductResearchActionAvailability,
  requestProductResearchAction,
} from "~/domains/retailer-capture/server/operations/product-capture-research-actions";
import { workQueueContract } from "~/domains/work-queue/work-queue.contract";
import {
  readKernelDiagnosticsSnapshot,
  retryKernelWork,
} from "~/domains/work/server/repo/kernel-diagnostics";
import { readWorkAttempts } from "~/domains/work/server/repo/work-attempts";
import { readMemberWorkChecklists } from "~/domains/work/server/repo/work-checklists";
import { mutateWorkPriority } from "~/domains/work/server/repo/work-priority";
import { readMemberWorkReceipts } from "~/domains/work/server/repo/work-receipts";
import { readMemberWorkLedger } from "~/domains/work/server/service/work-ledger";
import { workQueueComposition } from "~/domains/work/server/service/work-queue-composition";
import {
  readMemberRecordChecks,
  readMemberWorkCauses,
  readRecordWorkQueue,
} from "~/domains/work/server/service/work-queue-read";
import { readWorkResearch } from "~/domains/work/server/service/work-research";
import { readWorkStatusSnapshot } from "~/domains/work/server/service/work-status";
import { resolveShortcode } from "~/server/generic/shortcode/repo/shortcode-resolver";
import { isDirectMember } from "~/server/lib/member-actor";
import { implementOperationDomain } from "~/server/operation-runtime/operation-domain.server";

import {
  directMemberParty,
  requireDirectMemberParty,
} from "./work-records.server";

export const workQueueHandlers = implementOperationDomain(workQueueContract, {
  research: async (context, input) => {
    const member = await requireDirectMemberParty(
      context,
      "Research requires the member’s own session.",
      "Sign in as a household member to read Research.",
    );
    return readWorkResearch(
      context.db,
      { ledgerPartyId: member.id, userId: context.actorContext.userId },
      input,
      readProductResearchActionAvailability,
    );
  },
  researchAction: async (context, input) => {
    const member = await requireDirectMemberParty(
      context,
      "Research actions require the member’s own session.",
      "Sign in as a household member to act on Research.",
    );
    return requestProductResearchAction(
      context.db,
      { ledgerPartyId: member.id, userId: context.actorContext.userId },
      input,
    );
  },
  causes: async (context, input) => {
    const member = await requireDirectMemberParty(
      context,
      "Open checks require the household member's own session.",
      "Sign in as a household member to see open checks.",
    );
    return readMemberWorkCauses(context.db, member.id, input);
  },
  recordChecks: async (context, input) => {
    const member = await requireDirectMemberParty(
      context,
      "Record checks require the member's own session.",
      "Sign in as a household member to see open checks.",
    );
    return readMemberRecordChecks(context.db, member.id, input.id);
  },
  attempts: async (context, input) => {
    const member = await requireDirectMemberParty(
      context,
      "Work attempts require the member’s own session.",
      "Sign in as a household member to see Work attempts.",
    );
    return readWorkAttempts(
      context.db,
      {
        ledgerPartyId: member.id,
        userId: context.actorContext.userId,
      },
      input.id,
    );
  },
  diagnostics: (context) =>
    readKernelDiagnosticsSnapshot(context.db, context.actorContext),
  priority: async (context, input) => {
    const member = await requireDirectMemberParty(
      context,
      "Work priority controls require the household member's own session.",
      "Sign in as a household member to manage Work priority.",
    );
    return mutateWorkPriority(
      context.db,
      context.actorContext,
      member.id,
      input,
      {
        verifyActiveCheck: async ({ id, check }) => {
          const composition = workQueueComposition();
          const outcomeCheckByReason = new Map<string, Set<string>>();
          for (const source of composition.sources) {
            if (!source.outcomeCheck) continue;
            for (const reason of source.reasons) {
              const set =
                outcomeCheckByReason.get(reason.key) ?? new Set<string>();
              set.add(source.outcomeCheck);
              outcomeCheckByReason.set(reason.key, set);
            }
          }
          const work = await readRecordWorkQueue(context.db, {
            id,
            memberPartyId: member.id,
            memberOnly: true,
          });
          for (const item of work.items) {
            if (item.gaps.some((gap) => gap.check === check)) return true;
            for (const key of item.reasonKeys) {
              if (key === check || outcomeCheckByReason.get(key)?.has(check))
                return true;
            }
          }
          return false;
        },
      },
    );
  },
  retry: (_context, input) => retryKernelWork(input),
  status: (context, input) =>
    readWorkStatusSnapshot(context.db, {
      userId: context.auth.userId,
      directMember: isDirectMember(context.actorContext),
      resolveParty: () => context.currentParty(),
      readOnly: input.readOnly,
    }),
  ledger: async (context, input) => {
    const member = await requireDirectMemberParty(
      context,
      "The Work ledger requires the household member’s own session.",
      "Sign in as a household member to see the Work ledger.",
    );
    return readMemberWorkLedger(context.db, member.id, input);
  },
  checklists: async (context, input) => {
    const member = await requireDirectMemberParty(
      context,
      "Work checklists require the household member’s own session.",
      "Sign in as a household member to see Work checklists.",
    );
    return readMemberWorkChecklists(
      context.db,
      member.id,
      context.usdaService,
      input,
    );
  },
  receipts: async (context, input) => {
    const member = await requireDirectMemberParty(
      context,
      "Work receipts require the household member’s own session.",
      "Sign in as a household member to see Work receipts.",
    );
    return readMemberWorkReceipts(context.db, member.id, input);
  },
  forRecord: async (context, input) => {
    const record = await resolveShortcode(context.db, input.id);
    if (!record) return { items: [] };
    const memberPartyId = (await directMemberParty(context))?.id ?? null;
    return {
      items: await readNeedsYouForRecord(context.db, {
        entity: record.entity,
        entityId: record.id,
        memberPartyId,
        directMember: memberPartyId !== null,
      }),
    };
  },
});
