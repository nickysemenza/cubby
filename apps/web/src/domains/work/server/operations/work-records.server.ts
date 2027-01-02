import {
  browseWorkRecords,
  readWorkRecordCounts,
} from "~/domains/work/server/service/work-records";
import { workRecordsContract } from "~/domains/work/work-records.contract";
import { createAppError } from "~/server/errors/app-error";
import { isDirectMember } from "~/server/lib/member-actor";
import { implementOperationDomain } from "~/server/operation-runtime/operation-domain.server";
import type { AuthenticatedOperationContext } from "~/server/operation-runtime/operation.server";

type MemberSessionContext = Pick<
  AuthenticatedOperationContext,
  "actorContext" | "currentParty"
>;

/** The live member party acting directly, or null for anyone acting for one. */
export const directMemberParty = async (context: MemberSessionContext) =>
  isDirectMember(context.actorContext) ? await context.currentParty() : null;

export async function requireDirectMemberParty(
  context: MemberSessionContext,
  notDirectMessage: string,
  noMemberMessage: string = notDirectMessage,
) {
  if (!isDirectMember(context.actorContext))
    throw createAppError("HOUSEHOLD_MEMBER_REQUIRED", notDirectMessage);
  const party = await context.currentParty();
  if (!party)
    throw createAppError("HOUSEHOLD_MEMBER_REQUIRED", noMemberMessage);
  return party;
}

export const workRecordsHandlers = implementOperationDomain(
  workRecordsContract,
  {
    counts: async (context) => {
      const member = await requireDirectMemberParty(
        context,
        "Work records require the household member's own session.",
        "Sign in as a household member to browse Work records.",
      );
      return readWorkRecordCounts(context, new Date(), member.id);
    },
    browse: async (context, input) => {
      const member = await requireDirectMemberParty(
        context,
        "Work records require the household member's own session.",
        "Sign in as a household member to browse Work records.",
      );
      return browseWorkRecords(context, input, new Date(), member.id);
    },
  },
);
