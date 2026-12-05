import type { DurableObjectState } from "@cloudflare/workers-types";

import { SqlDurableObject } from "~/server/durable-sql-object";

import type { ShopOrderSearch, ShopRead } from "../policy/read";
import { ShopAccountStore } from "../repo/account-store";
import type { ShopMcpClient } from "../service/mcp-client";
import { ShopOAuthSession } from "../service/oauth";
import type { ShopAccountRpc } from "./rpc";

export class ShopAccountDurableObject
  extends SqlDurableObject
  implements ShopAccountRpc
{
  private readonly store: ShopAccountStore;
  private readonly oauth: ShopOAuthSession;
  private mcpModule?: Promise<typeof import("../service/mcp-client")>;
  private shopClient?: Promise<ShopMcpClient>;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.store = new ShopAccountStore(ctx.storage);
    this.oauth = new ShopOAuthSession(this.store, undefined, async (token) => {
      const { ShopMcpClient } = await this.loadMcp();
      const profile = await new ShopMcpClient({
        retryAfterMs: () => this.store.retryAfterMs(),
        limit: (ms, upstream) => this.store.limit(ms, upstream),
        recordSuccess: () => this.store.clearLimitStreak(),
        accessToken: async () => token,
      }).getAccount();
      return profile.buyer?.email ?? null;
    });
  }

  private loadMcp() {
    this.mcpModule ??= import("../service/mcp-client");
    return this.mcpModule;
  }

  private getShop() {
    this.shopClient ??= this.loadMcp().then(
      ({ ShopMcpClient }) =>
        new ShopMcpClient({
          retryAfterMs: () => this.store.retryAfterMs(),
          limit: (ms, upstream) => this.store.limit(ms, upstream),
          recordSuccess: () => this.store.clearLimitStreak(),
          accessToken: () => this.oauth.accessToken(),
        }),
    );
    return this.shopClient;
  }

  // workerd preserves standard Error messages but drops custom exception fields across RPC.
  private async shopRead<T>(
    operation: (shop: ShopMcpClient) => Promise<T>,
  ): Promise<ShopRead<T>> {
    const [{ ShopRateLimitedError, ShopUpstreamRejectedError }, shop] =
      await Promise.all([this.loadMcp(), this.getShop()]);
    try {
      return { ok: true as const, data: await operation(shop) };
    } catch (error) {
      if (error instanceof ShopRateLimitedError) {
        if (error.source === "local_gate") await this.store.recordDeferral();
        return {
          ok: false as const,
          code: error.code,
          source: error.source,
          retryAfterMs: error.retryAfterMs,
          ...(error.detail && { detail: error.detail }),
        };
      }
      if (error instanceof ShopUpstreamRejectedError) {
        return {
          ok: false as const,
          code: error.code,
          ...(error.detail && { detail: error.detail }),
        };
      }
      throw error;
    }
  }
  async gateState() {
    const [status, gate] = await Promise.all([
      this.oauth.status(),
      this.store.gate(),
    ]);
    return { connected: status.connected, ...gate };
  }
  status() {
    return this.oauth.status();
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
    return this.shopRead((shop) => shop.searchOrders(input));
  }
  getOrder(id: string) {
    return this.shopRead((shop) => shop.getOrder(id));
  }
  getAccount() {
    return this.shopRead((shop) => shop.getAccount());
  }
  lookupCatalog(ids: string[]) {
    return this.shopRead((shop) => shop.lookupCatalog(ids));
  }
  getProduct(id: string) {
    return this.shopRead((shop) => shop.getProduct(id));
  }
}
