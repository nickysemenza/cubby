import { expect, it, vi } from "vitest";

import { ShopMcpClient } from "./mcp-client";

const access = () => ({
  accessToken: vi.fn(async () => "example-token"),
  retryAfterMs: vi.fn(async () => 0),
  limit: vi.fn(async (ms: number) => ms),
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
            content: [],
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
    });
    expect(account.limit).toHaveBeenCalledWith(17000, kind === "http");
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
