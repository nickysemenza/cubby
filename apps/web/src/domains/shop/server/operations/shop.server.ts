import { buildActorContext } from "@cubby/schemas/context";
import { parseShortcodeFor } from "@cubby/schemas/identifiers";

import { readRun } from "~/domains/run/server/repo/ai-work-state";
import { shopContract } from "~/domains/shop/shop.contract";
import { implementOperationDomain } from "~/server/operation-runtime/operation-domain.server";

import type { ShopRead, ShopOrders } from "../policy/read";
import { scrubShopOrderPayload } from "../policy/scrub";
import { readShopOrderRawPayload } from "../repo/shop-order-read";
import {
  memberShopAccount,
  memberShopConnectionStatus,
} from "./member-account";
import { linkShopOrderPurchase } from "./order-relink";
import { setShopSourcePause, shopSourcePauseReview } from "./source-pause";
import {
  pauseShopSyncsForDisconnect,
  recoverStrandedShopBackfills,
  resumeAuthPausedShopSyncs,
  startShopSync,
} from "./sync";

async function liveResult(read: Promise<ShopRead<ShopOrders>>) {
  const result = await read;
  if (result.ok)
    return { ok: true as const, data: scrubShopOrderPayload(result.data) };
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
  searchLiveOrders: async (context, { pageSize, cursor, ...search }) => {
    const { account } = await memberShopAccount(context);
    return liveResult(
      account.searchOrders({
        ...search,
        pagination: { limit: pageSize, cursor },
      }),
    );
  },
  getLiveOrder: async (context, { id }) => {
    const { account } = await memberShopAccount(context);
    return liveResult(account.getOrder(id));
  },
  sourcePauseReview: shopSourcePauseReview,
  setSourcePause: setShopSourcePause,
  syncNow: async (context, input) => {
    const { party, userId, account } = await memberShopAccount(
      context,
      input.member,
    );
    if (!(await account.status()).connected)
      throw new Error("Connect Shop before starting a sync.");
    const runActor =
      userId && userId !== context.actorContext.userId
        ? buildActorContext(userId, context.actorContext.channel)
        : context.actorContext;
    const id = await startShopSync(
      context.db,
      runActor,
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
  status: (context, input) =>
    memberShopConnectionStatus(context, undefined, input?.member),
  clearRateLimit: (context, input) =>
    memberShopConnectionStatus(
      context,
      async (account, party) => {
        await account.clearRateLimit();
        await recoverStrandedShopBackfills(context.db, party.id, {
          force: true,
        });
        return account.status();
      },
      input?.member,
    ),
  startDevice: (context) =>
    memberShopConnectionStatus(context, (account) => account.startDevice()),
  pollDevice: (context) =>
    memberShopConnectionStatus(context, async (account, party) => {
      const next = await account.pollDevice();
      if (next.connected) {
        await resumeAuthPausedShopSyncs(
          context.db,
          party.id,
          "device_reconnected",
        );
      }
      return next;
    }),
  disconnect: (context, input) =>
    memberShopConnectionStatus(
      context,
      async (account, party) => {
        await account.disconnect();
        await pauseShopSyncsForDisconnect(context.db, party.id);
        return account.status();
      },
      input?.member,
    ),
});
