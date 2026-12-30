import { browserCompanionContract } from "~/domains/browser-companion/browser-companion.contract";
import {
  assertDirectMemberSession,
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

export const browserCompanionHandlers = implementOperationDomain(
  browserCompanionContract,
  {
    overview: async (context) => {
      const member = await readCaptureMember(context);
      const grants = await listMemberGrants(context.db, member.userId);
      return {
        grants: await Promise.all(grants.map(grantSummary)),
      };
    },
    memberOverview: async (context, input) => {
      const target = await resolveTargetMemberLogin(context, input?.member);
      const grants = await listMemberGrants(context.db, target.userId);
      return {
        grants: await Promise.all(grants.map(grantSummary)),
      };
    },
    revokeGrant: async (context, input) => {
      const member = await directCaptureMember(context);
      if (!(await revokeMemberGrant(context.db, member.userId, input.grantId)))
        throw createAppError(
          "BROWSER_GRANT_NOT_FOUND",
          "No active browser installation with that id.",
        );
      return { revoked: true };
    },
    revokeMemberGrant: async (context, input) => {
      assertDirectMemberSession(context);
      const target = await resolveTargetMemberLogin(context, input.member);
      if (!(await revokeMemberGrant(context.db, target.userId, input.grantId)))
        throw createAppError(
          "BROWSER_GRANT_NOT_FOUND",
          "No active browser installation with that id.",
        );
      return { revoked: true };
    },
  },
);
