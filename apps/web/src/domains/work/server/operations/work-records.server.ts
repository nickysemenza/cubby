import type { LedgerPartyId } from "@cubby/schemas/identifiers";

import {
  browseWorkRecords,
  readWorkRecordCounts,
} from "~/domains/work/server/service/work-records";
import { workRecordsContract } from "~/domains/work/work-records.contract";
import { createAppError } from "~/server/errors/app-error";
import { isDirectMember } from "~/server/lib/member-actor";
import { implementOperationDomain } from "~/server/operation-runtime/operation-domain.server";

async function requireMemberSession(context: {
  actorContext: Parameters<typeof isDirectMember>[0];
  currentParty: () => Promise<{ id: LedgerPartyId } | null>;
}): Promise<LedgerPartyId> {
  if (!isDirectMember(context.actorContext))
    throw createAppError(
      "HOUSEHOLD_MEMBER_REQUIRED",
      "Work records require the household member's own session.",
    );
  const member = await context.currentParty();
  if (!member)
    throw createAppError(
      "HOUSEHOLD_MEMBER_REQUIRED",
      "Sign in as a household member to browse Work records.",
    );
  return member.id;
}

export const workRecordsHandlers = implementOperationDomain(
  workRecordsContract,
  {
    counts: async (context) => {
      const memberPartyId = await requireMemberSession(context);
      return readWorkRecordCounts(context, new Date(), memberPartyId);
    },
    browse: async (context, input) => {
      const memberPartyId = await requireMemberSession(context);
      return browseWorkRecords(context, input, new Date(), memberPartyId);
    },
  },
);
