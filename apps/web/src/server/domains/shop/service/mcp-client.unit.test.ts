import { expect, it, vi } from "vitest";

import { ShopAccountStore } from "../repo/account-store";
import { ShopMcpClient } from "./mcp-client";

const access = () => ({
  accessToken: vi.fn(async () => "example-token"),
  retryAfterMs: vi.fn(async () => 0),
  limit: vi.fn(async (ms: number) => ms),
  recordSuccess: vi.fn(async () => {}),
});
type Call = {
  id: number;
  method: string;
  params: { name: string; arguments: unknown };
};
const result = (id: number, value: object) =>
  Response.json({
    jsonrpc: "2.0",
    id,
    result: { resultType: "complete", ...value },
  });

it("sends the pinned MCP headers, exact tool arguments and only the required bearer", async () => {
  const seen: { name: string; args: unknown; bearer: string | null }[] = [];
  const account = access();
  const client = new ShopMcpClient(account, async (input) => {
    const req = new Request(input);
    const rpc: Call = await req.json();
    expect(req.url).toBe("https://mcp.shop.com/");
    expect(req.headers.get("mcp-protocol-version")).toBe("2026-07-28");
    if (rpc.method === "server/discover")
      return result(rpc.id, {
        supportedVersions: ["2026-07-28"],
        capabilities: { tools: {} },
        _meta: {
          "io.modelcontextprotocol/serverInfo": {
            name: "example-shop",
            version: "1",
          },
        },
      });
    if (rpc.method === "tools/list") return result(rpc.id, { tools: [] });
    expect(req.headers.get("mcp-method")).toBe("tools/call");
    expect(req.headers.get("mcp-name")).toBe(rpc.params.name);
    seen.push({
      name: rpc.params.name,
      args: rpc.params.arguments,
      bearer: req.headers.get("authorization"),
    });
    return result(rpc.id, {
      content: [{ type: "text", text: '{"orders":[],"shipments":[]}' }],
    });
  });
  expect(await client.searchOrders({ filters: { status: "all" } })).toEqual({
    orders: [],
    shipments: [],
  });
  await client.getOrder("example-id");
  await client.getAccount();
  await client.lookupCatalog(["example-variant"]);
  await client.getProduct("example-product");
  expect(seen).toEqual([
    {
      name: "search_orders",
      args: { orders: { filters: { status: "all" } } },
      bearer: "Bearer example-token",
    },
    {
      name: "get_order",
      args: { id: "example-id" },
      bearer: "Bearer example-token",
    },
    { name: "get_account", args: {}, bearer: "Bearer example-token" },
    {
      name: "lookup_catalog",
      args: { catalog: { ids: ["example-variant"] } },
      bearer: null,
    },
    {
      name: "get_product",
      args: { catalog: { id: "example-product" } },
      bearer: null,
    },
  ]);
});

it.each(["http", "tool"])(
  "stops on a %s rate limit and refuses subsequent calls before fetching",
  async (kind) => {
    const account = access();
    const upstream = vi.fn<typeof fetch>(async (input) => {
      const rpc: Call = await new Request(input).json();
      if (rpc.method === "server/discover")
        return result(rpc.id, {
          supportedVersions: ["2026-07-28"],
          capabilities: { tools: {} },
          _meta: {
            "io.modelcontextprotocol/serverInfo": {
              name: "example-shop",
              version: "1",
            },
          },
        });
      if (rpc.method === "tools/list") return result(rpc.id, { tools: [] });
      return kind === "http"
        ? new Response(null, { status: 429, headers: { "Retry-After": "17" } })
        : result(rpc.id, {
            content: [{ type: "text", text: "Rate limit exceeded" }],
            isError: true,
            _meta: {
              "com.shopify/error": { code: "rate_limited", retry_after: 17 },
            },
          });
    });
    const client = new ShopMcpClient(account, upstream);
    await expect(client.getAccount()).rejects.toMatchObject({
      code: "shop_rate_limited",
      retryAfterMs: 17000,
      ...(kind === "tool" && { detail: "Rate limit exceeded" }),
    });
    expect(account.limit).toHaveBeenCalledWith(17000, true);
    account.retryAfterMs.mockResolvedValue(1234);
    upstream.mockClear();
    await expect(client.getProduct("item")).rejects.toMatchObject({
      code: "shop_rate_limited",
      retryAfterMs: 1234,
    });
    expect(upstream).not.toHaveBeenCalled();
  },
);

it("surfaces upstream_response_rejected with tool error detail", async () => {
  const account = access();
  const client = new ShopMcpClient(account, async (input) => {
    const rpc: Call = await new Request(input).json();
    if (rpc.method === "server/discover")
      return result(rpc.id, {
        supportedVersions: ["2026-07-28"],
        capabilities: { tools: {} },
        _meta: {
          "io.modelcontextprotocol/serverInfo": {
            name: "example-shop",
            version: "1",
          },
        },
      });
    if (rpc.method === "tools/list") return result(rpc.id, { tools: [] });
    return result(rpc.id, {
      content: [{ type: "text", text: "Upstream payload failed validation" }],
      isError: true,
      _meta: {
        "com.shopify/error": { code: "upstream_response_rejected" },
      },
    });
  });
  await expect(
    client.searchOrders({ filters: { status: "all" } }),
  ).rejects.toMatchObject({
    code: "upstream_response_rejected",
    detail: "Upstream payload failed validation",
  });
});

it("backs off exponentially on consecutive rate limits and resets after a successful call", async () => {
  const map = new Map<string, unknown>();
  const storage = {
    get: async (key: string | string[]) => {
      if (Array.isArray(key)) {
        const out = new Map<string, unknown>();
        for (const k of key) if (map.has(k)) out.set(k, map.get(k));
        return out;
      }
      return map.get(key);
    },
    put: async (key: string, value: unknown) => {
      map.set(key, value);
    },
    delete: async (key: string) => map.delete(key),
    transaction: async <T>(fn: (tx: unknown) => Promise<T>) => fn(storage),
  };
  const store = new ShopAccountStore(storage as never);
  vi.useFakeTimers();
  try {
    vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
    expect(await store.limit(60_000, true)).toBe(60_000);
    vi.advanceTimersByTime(60_000);
    expect(await store.limit(60_000, true)).toBe(120_000);
    vi.advanceTimersByTime(120_000);
    expect(await store.limit(60_000, true)).toBe(240_000);
    vi.advanceTimersByTime(240_000);
    expect(await store.limit(60_000, true)).toBe(480_000);
    vi.advanceTimersByTime(480_000);
    expect(await store.limit(60_000, true)).toBe(960_000);
    vi.advanceTimersByTime(960_000);
    expect(await store.limit(60_000, true)).toBe(1_920_000);
    vi.advanceTimersByTime(1_920_000);
    expect(await store.limit(60_000, true)).toBe(3_840_000);
    vi.advanceTimersByTime(3_840_000);
    expect(await store.limit(60_000, true)).toBe(7_680_000);
    vi.advanceTimersByTime(7_680_000);
    expect(await store.limit(60_000, true)).toBe(15_360_000);
    vi.advanceTimersByTime(15_360_000);
    expect(await store.limit(60_000, true)).toBe(30_720_000);
    vi.advanceTimersByTime(30_720_000);
    expect(await store.limit(60_000, true)).toBe(61_440_000);
    vi.advanceTimersByTime(61_440_000);
    expect(await store.limit(60_000, true)).toBe(86_400_000);
    vi.advanceTimersByTime(86_400_000);
    expect(await store.limit(60_000, true)).toBe(86_400_000);
    await store.clearLimitStreak();
    vi.advanceTimersByTime(86_400_000);
    expect(await store.limit(60_000, true)).toBe(60_000);
    expect((await store.gate()).upstream429Count).toBe(14);
  } finally {
    vi.useRealTimers();
  }
});
