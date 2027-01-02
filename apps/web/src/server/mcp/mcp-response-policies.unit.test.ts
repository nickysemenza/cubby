import { parseEntityId } from "@cubby/schemas/identifiers";
import { fromPartial } from "@total-typescript/shoehorn";
import { describe, expect, it, vi } from "vite-plus/test";
import { z } from "zod";

import { withCfEnv } from "~/server/cf-env";
import { externalAccountName } from "~/server/generic/external-account/client";
import type { ShopAccountRpc } from "~/server/generic/external-account/rpc";
import type { CurrentParty } from "~/server/http/request-context";

import { callMcpTool } from "../testing/mcp-test-utils";
import { createMcpServer } from "./server";

describe("MCP response policies", () => {
  it("routes live reads to the calling member, scrubs nested secrets and returns the rate gate without retrying", async () => {
    const party = parseEntityId(
      "ledgerParty",
      "00000000-0000-4000-8000-000000000001",
    );
    const getOrder = vi.fn<ShopAccountRpc["getOrder"]>().mockResolvedValue({
      ok: true,
      data: {
        orders: [
          {
            id: "synthetic-order",
            details: [
              { url: "/orders/example?key=synthetic-secret&view=tracking" },
              {
                trackingUrl:
                  "https://carrier.example/track?key=synthetic-secret&view=tracking",
              },
            ],
          },
        ],
      },
    });
    const searchOrders = vi
      .fn<ShopAccountRpc["searchOrders"]>()
      .mockResolvedValue({
        ok: false,
        code: "shop_rate_limited",
        source: "http_429",
        retryAfterMs: 42_000,
      });
    const getByName = vi.fn(() => fromPartial({ getOrder, searchOrders }));
    const member = {
      currentParty: async () => fromPartial<CurrentParty>({ id: party }),
    };
    await withCfEnv(
      fromPartial<Env>({ EXTERNAL_ACCOUNT: { getByName } }),
      async () => {
        const get = () =>
          callMcpTool(
            createMcpServer(),
            "shop_read",
            { action: "get_live_order", input: { id: "synthetic-order" } },
            member,
          );
        const result = await get();
        expect(result.structuredContent).toMatchObject({
          ok: true,
          data: {
            orders: [
              {
                details: [
                  { url: "[Redacted]" },
                  {
                    trackingUrl: "https://carrier.example/track?view=tracking",
                  },
                ],
              },
            ],
          },
        });
        expect(JSON.stringify(result)).not.toMatch(
          /synthetic-secret|[?&]key=/u,
        );
        expect(getByName).toHaveBeenCalledExactlyOnceWith(
          externalAccountName("shop", party),
          { locationHint: "wnam" },
        );
        expect(getOrder).toHaveBeenCalledExactlyOnceWith("synthetic-order");
        const search = (limit: number) =>
          callMcpTool(
            createMcpServer(),
            "shop_read",
            { action: "search_live_orders", input: { pageSize: limit } },
            member,
          );
        expect((await search(10)).structuredContent).toEqual({
          ok: false,
          code: "shop_rate_limited",
          source: "http_429",
          retryAfterMs: 42_000,
        });
        expect((await search(11)).isError).toBe(true);
        expect(searchOrders).toHaveBeenCalledTimes(1);
        getOrder.mockRejectedValueOnce(new Error("Connect Shop in Settings."));
        expect((await get()).isError).toBe(true);
        const refused = await callMcpTool(
          createMcpServer(),
          "shop_read",
          { action: "get_live_order", input: { id: "synthetic-order" } },
          { currentParty: async () => null },
        );
        expect(refused.isError).toBe(true);
        expect(getOrder).toHaveBeenCalledTimes(2);
      },
    );
  });
  it("names the failing paths of a malformed import and points at describe instead of leaving the agent to guess", async () => {
    const result = await callMcpTool(createMcpServer(), "purchase_import", {
      action: "prepare",
      input: { orders: [{}] },
    });
    expect(result.isError).toBe(true);
    const text = JSON.stringify(result.content);
    expect(text).toContain("INVALID_INPUT");
    expect(text).not.toContain("inputSchema");
    expect(result._meta?.["cubby/error"]).toMatchObject({
      message: expect.stringMatching(
        /^Invalid input at .* and \d+ more; see issues$/u,
      ),
      issues: expect.arrayContaining([
        expect.objectContaining({ path: ["orders", 0, "stableOrderId"] }),
      ]),
      next: expect.stringContaining(
        'call describe with input.actions ["prepare"]',
      ),
    });
  });

  it("pages compact USDA search rows by cursor and preserves complete totals", async () => {
    // A complete member row: the runner validates the member's own output
    // before the MCP projection slims it.
    const row = {
      fdc_id: 9900001,
      description: "Synthetic rolled oats",
      inferredUnitMappings: [],
      foodInfo: {
        data_type: "foundation_food",
        description: "Synthetic rolled oats",
      },
      brandedFoodInfo: null,
      legacyFoodInfo: null,
      nutritionInfo: { nutrientsPer100: { "208": 380 } },
      portionInfoRaw: [],
      linkedProducts: [],
    };
    const listFoods = vi.fn(async (..._args: unknown[]) => ({
      data: [row],
      count: 123,
    }));
    const search = (input: {
      cursor?: string;
      pageSize: number;
      query?: string;
    }) =>
      callMcpTool(
        createMcpServer(),
        "product_enrichment_read",
        { action: "search", input: { query: "synthetic oats", ...input } },
        { usdaService: fromPartial({ listFoods }) },
      );
    const first = await search({ pageSize: 1 });
    expect(first.isError).not.toBe(true);
    expect(first.structuredContent).toEqual({
      items: [
        expect.objectContaining({
          fdc_id: 9900001,
          description: "Synthetic rolled oats",
          nutrientsPer100: { "208": 380 },
        }),
      ],
      pageSize: 1,
      nextCursor: expect.any(String),
      totalCount: 123,
    });
    const cursor = z
      .object({ nextCursor: z.string() })
      .parse(first.structuredContent).nextCursor;
    const second = await search({ cursor, pageSize: 1 });
    expect(second.isError).not.toBe(true);
    // A cursor continues only the read that issued it.
    const other = await search({ cursor, pageSize: 1, query: "synthetic rye" });
    expect(other.isError).toBe(true);
    expect(other._meta?.["cubby/error"]).toMatchObject({
      issues: [expect.objectContaining({ path: ["cursor"] })],
    });
    expect(listFoods.mock.calls.map((call) => call.at(3))).toEqual([
      { pageIndex: 0, pageSize: 1 },
      { pageIndex: 1, pageSize: 1 },
    ]);
  });

  it.each([
    ["activity_read", "report"],
    ["product_enrichment_read", "search"],
  ])(
    "rejects invalid or legacy paging before executing %s.%s",
    async (tool, action) => {
      for (const input of [
        { pageIndex: 1 },
        { cursor: "not-a-cursor" },
        { pageSize: 0 },
        { pageSize: 101 },
      ]) {
        const result = await callMcpTool(
          createMcpServer(),
          tool,
          {
            action,
            input: {
              query: "synthetic food",
              type: "orphanedProducts",
              ...input,
            },
          },
          {},
        );
        expect(result.isError).toBe(true);
      }
    },
  );
});
