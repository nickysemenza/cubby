import { describe, expect, it } from "vitest";

import { purchaseAgentToolCatalog } from "./agent-tool-catalog";
import { listMcpToolCatalog } from "./server";
import { MCP_TOOL_BINDINGS } from "./tool-bindings";

describe("household action catalog", () => {
  it("publishes only the member order reads, sync and exact-identifier enrichment for Shop", () => {
    const shopRead = MCP_TOOL_BINDINGS.shop_read!;
    expect(shopRead).toMatchObject({ readOnly: true, openWorld: true });
    expect(Object.keys(shopRead.actions).sort()).toEqual([
      "get_live_order",
      "order_payload",
      "search_live_orders",
      "status",
    ]);
    const shop = MCP_TOOL_BINDINGS.shop!;
    expect(shop).toMatchObject({ readOnly: false, openWorld: true });
    expect(Object.keys(shop.actions).sort()).toEqual(["sync_now"]);
    expect(
      MCP_TOOL_BINDINGS.product_enrichment_read!.actions.lookup_shopify_variant,
    ).toMatchObject({
      kind: "query",
      operation: "product.lookupShopifyVariant",
    });
    const names = Object.entries(MCP_TOOL_BINDINGS).flatMap(([tool, group]) => [
      tool,
      ...Object.keys(group.actions),
    ]);
    expect(
      names.filter((name) =>
        /(?:ask_business|search_catalog|search_global_products|lookup_catalog|(?:^|_)(?:cart|checkout|spend_(?:permission|request))(?:_|$))/.test(
          name,
        ),
      ),
    ).toEqual([]);
  });
  it("publishes each registered tool and its actions to the coordinator", async () => {
    const member = await listMcpToolCatalog();
    const entry = ({
      name,
      description,
    }: {
      name: string;
      description?: string;
    }) => ({ name, description });
    expect(purchaseAgentToolCatalog().map(entry)).toEqual(
      member.tools.map(entry),
    );
  });
});
