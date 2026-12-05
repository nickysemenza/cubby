import type { shopRateLimitSource } from "@cubby/schemas/shop-fields";
import {
  Client,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import { z } from "zod";

import { retryAfterMs, SHOP_RESOURCE } from "../policy/oauth";
import type { ShopOrderSearch } from "../policy/read";

export class ShopRateLimitedError extends Error {
  readonly code = "shop_rate_limited";
  constructor(
    readonly retryAfterMs: number,
    readonly source: z.infer<typeof shopRateLimitSource> = "local_gate",
  ) {
    super(`shop_rate_limited: Retry after ${retryAfterMs} ms.`);
  }
}

export class ShopUpstreamRejectedError extends Error {
  readonly code = "upstream_response_rejected";
  constructor(
    readonly tool: string,
    readonly detail?: string,
  ) {
    super(
      detail
        ? `Shop ${tool} failed (upstream_response_rejected): ${detail}`
        : `Shop ${tool} failed (upstream_response_rejected).`,
    );
  }
}

type ShopAccess = {
  accessToken(): Promise<string>;
  retryAfterMs(): Promise<number>;
  limit(ms: number, http429?: boolean): Promise<number>;
};

const shopError = z.object({
  code: z.string(),
  retry_after: z.number().positive().optional(),
});
const textBlock = z.object({ type: z.literal("text"), text: z.string() });
const readResult = z.object({
  isError: z.boolean().optional(),
  content: z.array(z.unknown()).default([]),
  structuredContent: z.unknown().optional(),
  _meta: z.record(z.string(), z.unknown()).optional(),
});
const record = z.record(z.string(), z.json());
const profile = z
  .object({
    buyer: z
      .object({ email: z.email().nullish() })
      .catchall(z.json())
      .nullish(),
  })
  .catchall(z.json());
const orders = z
  .object({
    orders: z.array(record).optional(),
    shipments: z.array(record).optional(),
  })
  .catchall(z.json());

/** Every invocation owns its transport and closes it, including on a refusal.
 * Only account and order calls attach the member's credential. */
export class ShopMcpClient {
  constructor(
    private readonly account: ShopAccess | null,
    private readonly upstream: typeof fetch = (input, init) =>
      fetch(input, init),
  ) {}

  private async call(
    name:
      | "search_orders"
      | "get_order"
      | "get_account"
      | "lookup_catalog"
      | "get_product",
    args: Record<string, unknown>,
  ) {
    const remaining = (await this.account?.retryAfterMs()) ?? 0;
    if (remaining > 0) throw new ShopRateLimitedError(remaining);
    const authorized =
      name === "search_orders" ||
      name === "get_order" ||
      name === "get_account";
    if (authorized && !this.account) throw new Error("Shop account required.");
    const token = authorized ? await this.account?.accessToken() : null;
    const limit = (ms: number, http429: boolean) =>
      this.account?.limit(ms, http429) ?? ms;
    let limited: ShopRateLimitedError | undefined;
    const transport = new StreamableHTTPClientTransport(
      new URL(SHOP_RESOURCE),
      {
        fetch: async (input, init) => {
          // A discovery/list failure can be swallowed by the SDK cache.
          // Check the gate for every outbound request as well as on admission.
          if (limited) throw limited;
          const wait = (await this.account?.retryAfterMs()) ?? 0;
          if (wait > 0) {
            limited = new ShopRateLimitedError(wait);
            throw limited;
          }
          const request = new Request(input, { ...init, redirect: "manual" });
          if (new URL(request.url).origin !== SHOP_RESOURCE)
            throw new Error("Unexpected Shop transport origin.");
          if (token && request.headers.get("Mcp-Name") === name)
            request.headers.set("Authorization", `Bearer ${token}`);
          const response = await this.upstream(request, { redirect: "manual" });
          if (response.status === 429) {
            const delay = retryAfterMs(
              response.headers.get("Retry-After"),
              Date.now(),
            );
            limited = new ShopRateLimitedError(
              await limit(delay, true),
              "http_429",
            );
            await response.body?.cancel();
            throw limited;
          }
          return response;
        },
      },
    );
    const client = new Client(
      { name: "Cubby", version: "1.0.0" },
      { versionNegotiation: { mode: { pin: "2026-07-28" } } },
    );
    try {
      await client.connect(transport);
      const result = readResult.parse(
        await client.callTool({ name, arguments: args }),
      );
      const refusal = shopError.safeParse(
        result._meta?.["com.shopify/error"],
      ).data;
      if (refusal?.code === "rate_limited")
        throw new ShopRateLimitedError(
          await limit((refusal.retry_after ?? 60) * 1000, false),
          "upstream_tool",
        );
      if (result.isError) {
        const detail = textBlock
          .safeParse(result.content[0])
          .data?.text.trim()
          .slice(0, 200);
        if (refusal?.code === "upstream_response_rejected")
          throw new ShopUpstreamRejectedError(name, detail || undefined);
        throw new Error(
          detail
            ? `Shop ${name} failed (${refusal?.code ?? "tool_error"}): ${detail}`
            : `Shop ${name} failed (${refusal?.code ?? "tool_error"}).`,
        );
      }
      if (result.structuredContent !== undefined)
        return record.parse(result.structuredContent);
      return record.parse(JSON.parse(textBlock.parse(result.content[0]).text));
    } catch (error) {
      // The SDK wraps transport exceptions. Preserve the typed admission error.
      throw limited ?? error;
    } finally {
      await client.close();
    }
  }

  async searchOrders(input: ShopOrderSearch = {}) {
    return orders.parse(await this.call("search_orders", { orders: input }));
  }
  async getOrder(id: string) {
    return orders.parse(await this.call("get_order", { id }));
  }
  async getAccount() {
    return profile.parse(await this.call("get_account", {}));
  }
  lookupCatalog(ids: string[]) {
    return this.call("lookup_catalog", { catalog: { ids } });
  }
  getProduct(id: string) {
    return this.call("get_product", { catalog: { id } });
  }
}
