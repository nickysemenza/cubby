import type { DurableObjectState } from "@cloudflare/workers-types";

import { SqlDurableObject } from "~/server/durable-sql-object";

import type { ShopOrderSearch, ShopRead } from "../policy/read";
import { ShopAccountStore } from "../repo/account-store";
import { ShopMcpClient, ShopRateLimitedError } from "../service/mcp-client";
import { ShopOAuthSession } from "../service/oauth";
import type { ShopAccountRpc } from "./rpc";

// workerd preserves standard Error messages but drops custom exception fields across RPC.
async function shopRead<T>(operation: () => Promise<T>): Promise<ShopRead<T>> {
  try {
    return { ok: true as const, data: await operation() };
  } catch (error) {
    if (error instanceof ShopRateLimitedError)
      return {
        ok: false as const,
        code: error.code,
        retryAfterMs: error.retryAfterMs,
      };
    throw error;
  }
}
export class ShopAccountDurableObject
  extends SqlDurableObject
  implements ShopAccountRpc
{
  private readonly oauth: ShopOAuthSession;
  private readonly shop: ShopMcpClient;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    const store = new ShopAccountStore(ctx.storage);
    const gate = {
      retryAfterMs: () => store.retryAfterMs(),
      limit: (ms: number) => store.limit(ms),
    };
    this.oauth = new ShopOAuthSession(store, undefined, async (token) => {
      const profile = await new ShopMcpClient({
        ...gate,
        accessToken: async () => token,
      }).getAccount();
      return profile.buyer?.email ?? null;
    });
    this.shop = new ShopMcpClient({
      ...gate,
      accessToken: () => this.oauth.accessToken(),
    });
  }
  status() {
    return this.oauth.status();
  }
  startCimd(origin: string) {
    return this.oauth.startCimd(origin);
  }
  finishCimd(state: string, code: string | null) {
    return this.oauth.finishCimd(state, code);
  }
  startDevice() {
    return this.oauth.startDevice();
  }
  pollDevice() {
    return this.oauth.pollDevice();
  }
  disconnect() {
    return this.oauth.disconnect();
  }
  searchOrders(input: ShopOrderSearch) {
    return shopRead(() => this.shop.searchOrders(input));
  }
  getOrder(id: string) {
    return shopRead(() => this.shop.getOrder(id));
  }
  getAccount() {
    return shopRead(() => this.shop.getAccount());
  }
  lookupCatalog(ids: string[]) {
    return shopRead(() => this.shop.lookupCatalog(ids));
  }
  getProduct(id: string) {
    return shopRead(() => this.shop.getProduct(id));
  }
}
