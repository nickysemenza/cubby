import { browserCompanionContract } from "~/domains/browser-companion/browser-companion.contract";
import { createAppError } from "~/server/errors/app-error";
import { implementOperationDomain } from "~/server/operation-runtime/operation-domain.server";

import {
  grantSummary,
  listMemberGrants,
  revokeMemberGrant,
} from "../repo/grants";
import { readMemberSettings, updateMemberSettings } from "../repo/settings";
import { directCaptureMember, readCaptureMember } from "./session-member";

export const browserCompanionHandlers = implementOperationDomain(
  browserCompanionContract,
  {
    overview: async (context) => {
      const member = await readCaptureMember(context);
      const [settings, grants] = await Promise.all([
        readMemberSettings(context.db, member),
        listMemberGrants(context.db, member.userId),
      ]);
      return {
        settings,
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
    updateSettings: async (context, input) =>
      updateMemberSettings(
        context.db,
        await directCaptureMember(context),
        input,
      ),
  },
);
