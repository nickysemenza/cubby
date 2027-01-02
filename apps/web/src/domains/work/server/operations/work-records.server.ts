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
  currentParty: () => Promise<{ id: string } | null>;
}) {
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
}

export const workRecordsHandlers = implementOperationDomain(
  workRecordsContract,
  {
    counts: async (context) => {
      await requireMemberSession(context);
      return readWorkRecordCounts(context);
    },
    browse: async (context, input) => {
      await requireMemberSession(context);
      return browseWorkRecords(context, input);
    },
  },
);
