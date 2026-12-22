import { ledgerPartyContract } from "~/domains/finance/finance.contract";
import { listMemberLogins } from "~/domains/ledger-party/server/repo/member-login";
import { implementOperationDomain } from "~/server/operation-runtime/operation-domain.server";

export const ledgerPartyHandlers = implementOperationDomain(
  ledgerPartyContract,
  {
    memberLogins: (context) => listMemberLogins(context.db),
    setMemberLogin: async (context, input) => {
      // Every signed-in document reads the logins; only Settings links one.
      const { setMemberLoginParty } =
        // oxlint-disable-next-line cubby/no-arbitrary-dynamic-import -- keeps the shell's login read off the audit and removal graph.
        await import("~/domains/ledger-party/server/repo/member-login-write");
      await setMemberLoginParty(
        context.db,
        input.userId,
        input.ledgerParty,
        context.actorContext,
      );
      return listMemberLogins(context.db);
    },
  },
);
