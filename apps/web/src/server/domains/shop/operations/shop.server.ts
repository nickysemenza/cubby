import { shopContract } from "~/contracts/shop.contract";
import { implementOperationDomain } from "~/server/operation-runtime/operation-domain.server";

import { memberShopAccount } from "./member-account";

export const shopHandlers = implementOperationDomain(shopContract, {
  status: async (context) => (await memberShopAccount(context)).status(),
  startDevice: async (context) =>
    (await memberShopAccount(context)).startDevice(),
  pollDevice: async (context) =>
    (await memberShopAccount(context)).pollDevice(),
  disconnect: async (context) =>
    (await memberShopAccount(context)).disconnect(),
});
