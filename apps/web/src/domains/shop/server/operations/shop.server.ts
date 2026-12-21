import { parseShortcodeFor } from "@cubby/schemas/identifiers";

import { readRun } from "~/domains/run/server/repo/ai-work-state";
import { shopContract } from "~/domains/shop/shop.contract";
import { implementOperationDomain } from "~/server/operation-runtime/operation-domain.server";

import type { ShopRead, ShopOrders } from "../policy/read";
import { scrubRecord } from "../policy/scrub";
import { readShopOrderRawPayload } from "../repo/shop-order-read";
import { memberShopAccount } from "./member-account";
import { linkShopOrderPurchase } from "./order-intake";
import { startShopSync } from "./sync";

async function liveResult(read: Promise<ShopRead<ShopOrders>>) {
  const result = await read;
  if (result.ok) return { ok: true as const, data: scrubRecord(result.data) };
  if (result.code === "upstream_response_rejected") {
    throw new Error(
      result.detail
        ? `Shop request rejected upstream: ${result.detail}`
        : "Shop request rejected upstream.",
    );
  }
  return result;
}

export const shopHandlers = implementOperationDomain(shopContract, {
  searchLiveOrders: async (context, { pageSize, cursor, ...search }) =>
    liveResult(
      (await memberShopAccount(context)).searchOrders({
        ...search,
        pagination: { limit: pageSize, cursor },
      }),
    ),
  getLiveOrder: async (context, { id }) =>
    liveResult((await memberShopAccount(context)).getOrder(id)),
  syncNow: async (context, input) => {
    const account = await memberShopAccount(context);
    if (!(await account.status()).connected)
      throw new Error("Connect Shop before starting a sync.");
    const party = await context.currentParty();
    if (!party) throw new Error("Shop sync requires a household member.");
    const id = await startShopSync(
      context.db,
      context.actorContext,
      party.id,
      input.mode,
      false,
      input.from,
    );
    const owner = await readRun(context.db, id);
    if (!owner) throw new Error("Shop sync could not start.");
    return { run: parseShortcodeFor("run", owner.shortcode) };
  },
  linkPurchase: async (context, { id, purchaseId }) =>
    linkShopOrderPurchase(context.db, id, purchaseId),
  orderPayload: async (context, { id }) =>
    readShopOrderRawPayload(context.db, id),
  status: async (context) => (await memberShopAccount(context)).status(),
  clearRateLimit: async (context) => {
    const account = await memberShopAccount(context);
    await account.clearRateLimit();
    return account.status();
  },
  startDevice: async (context) =>
    (await memberShopAccount(context)).startDevice(),
  pollDevice: async (context) =>
    (await memberShopAccount(context)).pollDevice(),
  disconnect: async (context) => {
    const account = await memberShopAccount(context);
    await account.disconnect();
    return account.status();
  },
});
