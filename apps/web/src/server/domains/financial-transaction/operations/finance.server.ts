import { ledgerPartyContract } from "~/contracts/finance.contract";
import {
  listMemberLogins,
  setMemberLoginParty,
} from "~/server/domains/ledger-party/repo/member-login";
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
