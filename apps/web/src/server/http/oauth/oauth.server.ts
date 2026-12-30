import { oauthContract } from "~/contracts/connected-apps.contract";
import { resolveTargetMemberLogin } from "~/domains/ledger-party/server/repo/target-member";
import {
  countOrphanedOAuthClients,
  listConnectedApps,
  pruneOrphanedOAuthClients,
  revokeConnectedApp,
} from "~/server/http/oauth/oauth-consent";
import { implementOperationDomain } from "~/server/operation-runtime/operation-domain.server";

export const oauthHandlers = implementOperationDomain(oauthContract, {
  listConnectedApps: async (context, input) => {
    const userId = input?.member
      ? (await resolveTargetMemberLogin(context, input.member)).userId
      : context.actorContext.userId;
    return listConnectedApps(context.db, userId);
  },
  revokeConnectedApp: async (context, input) => {
    const userId = input.member
      ? (await resolveTargetMemberLogin(context, input.member)).userId
      : context.actorContext.userId;
    return revokeConnectedApp(context.db, userId, input.consentId);
  },
  countOrphanedClients: (context) => countOrphanedOAuthClients(context.db),
  pruneOrphanedClients: (context) => pruneOrphanedOAuthClients(context.db),
});
