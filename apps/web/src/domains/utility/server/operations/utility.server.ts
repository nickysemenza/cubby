import { utilityContract } from "~/domains/utility/utility.contract";
import { implementOperationDomain } from "~/server/operation-runtime/operation-domain.server";

import { readUtilityBills, recordUtility } from "../repo/utility";

export const utilityHandlers = implementOperationDomain(utilityContract, {
  bills: (context, input) => readUtilityBills(context.db, input),
  record: (context, input) => recordUtility(context.db, input),
});
