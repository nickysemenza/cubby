import { describe, expect, it } from "vite-plus/test";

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
  it("scopes a Run's catalog to the writers its purpose can reach and every local read", () => {
    const bindingByName = new Map(Object.entries(MCP_TOOL_BINDINGS));
    const names = (purpose: "mail_import" | "photo_inventory") =>
      purchaseAgentToolCatalog(purpose).map((tool) => tool.name);
    const writers = (purpose: "mail_import" | "photo_inventory") =>
      names(purpose).filter((name) => !bindingByName.get(name)?.readOnly);
    expect(writers("mail_import").sort()).toEqual([
      "entity",
      "field_authority",
      "finance",
      "purchase_import",
      "run",
      "shipments",
    ]);
    expect(writers("photo_inventory").sort()).toEqual([
      "entity",
      "field_authority",
      "run",
    ]);
    for (const purpose of ["mail_import", "photo_inventory"] as const) {
      expect(names(purpose)).toEqual(
        expect.arrayContaining([
          "entity_read",
          "playbook",
          "purchase_import_read",
          "run_read",
        ]),
      );
      // Member controls are refused to every delegated Run.
      expect(names(purpose)).not.toContain("ai_funding");
    }
  });
});
