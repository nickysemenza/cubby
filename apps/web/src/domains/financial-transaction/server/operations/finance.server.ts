import { ledgerPartyContract } from "~/domains/finance/finance.contract";
import {
  listMemberLogins,
  setMemberLoginParty,
} from "~/domains/ledger-party/server/repo/member-login";
import { implementOperationDomain } from "~/server/operation-runtime/operation-domain.server";

export const ledgerPartyHandlers = implementOperationDomain(
  ledgerPartyContract,
  {
    memberLogins: (context) => listMemberLogins(context.db),
    setMemberLogin: async (context, input) => {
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
