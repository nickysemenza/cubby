import { browserCompanionContract } from "~/domains/browser-companion/browser-companion.contract";
import {
  assertDirectMember,
  resolveTargetMemberLogin,
} from "~/domains/ledger-party/server/repo/target-member";
import { createAppError } from "~/server/errors/app-error";
import { implementOperationDomain } from "~/server/operation-runtime/operation-domain.server";

import {
  grantSummary,
  listMemberGrants,
  revokeMemberGrant,
} from "../repo/grants";
import { directCaptureMember, readCaptureMember } from "./session-member";

const listGrantSummaries = async (
  db: Parameters<typeof listMemberGrants>[0],
  userId: Parameters<typeof listMemberGrants>[1],
) => {
  const grants = await listMemberGrants(db, userId);
  return {
    grants: await Promise.all(grants.map(grantSummary)),
  };
};

const revokeGrantOrThrow = async (
  db: Parameters<typeof revokeMemberGrant>[0],
  userId: Parameters<typeof revokeMemberGrant>[1],
  grantId: Parameters<typeof revokeMemberGrant>[2],
) => {
  if (!(await revokeMemberGrant(db, userId, grantId)))
    throw createAppError(
      "BROWSER_GRANT_NOT_FOUND",
      "No active browser installation with that id.",
    );
  return { revoked: true };
};

export const browserCompanionHandlers = implementOperationDomain(
  browserCompanionContract,
  {
    overview: async (context) => {
      const member = await readCaptureMember(context);
      return listGrantSummaries(context.db, member.userId);
    },
    memberOverview: async (context, input) => {
      const target = await resolveTargetMemberLogin(context, input?.member);
      return listGrantSummaries(context.db, target.userId);
    },
    revokeGrant: async (context, input) => {
      const member = await directCaptureMember(context);
      return revokeGrantOrThrow(context.db, member.userId, input.grantId);
    },
    revokeMemberGrant: async (context, input) => {
      assertDirectMember(context.actorContext);
      const target = await resolveTargetMemberLogin(context, input.member);
      return revokeGrantOrThrow(context.db, target.userId, input.grantId);
    },
  },
);
