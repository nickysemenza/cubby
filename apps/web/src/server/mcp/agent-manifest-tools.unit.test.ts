import {
  mailDismissalCategory,
  mailResolveInput,
} from "@cubby/schemas/mailbox-research";
import { describe, expect, it } from "vite-plus/test";

import { purchaseAgentToolCatalog } from "./agent-tool-catalog";
import { listMcpToolCatalog } from "./server";
import { mcpToolSource, MCP_TOOL_SOURCES } from "./tool-binding";
import { MCP_TOOL_BINDINGS } from "./tool-bindings";

describe("household action catalog", () => {
  it("loads only the selected actions and keeps the full catalog's overrides", async () => {
    const subset = mcpToolSource("run_read", new Set(["repair_context"]));
    const selected = await subset.load();
    expect(Object.keys(selected.actions)).toEqual(["repair_context"]);
    expect(await subset.load()).toBe(selected);
    for (const [name, expected] of Object.entries(MCP_TOOL_BINDINGS)) {
      expect(await MCP_TOOL_SOURCES[name]?.load()).toEqual(expected);
    }
    expect(selected.actions.repair_context).toEqual(
      MCP_TOOL_BINDINGS.run_read.actions.repair_context,
    );
  });
  it("publishes only the member order reads, sync and exact-identifier enrichment for Shop", () => {
    const shopRead = MCP_TOOL_BINDINGS.shop_read;
    expect(shopRead).toMatchObject({ readOnly: true, openWorld: true });
    expect(Object.keys(shopRead.actions).sort()).toEqual([
      "get_live_order",
      "order_payload",
      "search_live_orders",
      "source_pause_review",
      "status",
    ]);
    const shop = MCP_TOOL_BINDINGS.shop;
    expect(shop).toMatchObject({ readOnly: false, openWorld: true });
    expect(Object.keys(shop.actions).sort()).toEqual([
      "link_purchase",
      "set_source_pause",
      "sync_now",
    ]);
    expect(
      MCP_TOOL_BINDINGS.product_enrichment_read.actions.lookup_shopify_variant,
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
  it("offers the unresolved and non-actionable dismissal shapes on the scoped writer without needing describe", () => {
    const catalog = purchaseAgentToolCatalog("mail_import");
    const writer = catalog.find((tool) => tool.name === "purchase_import");
    const reader = catalog.find((tool) => tool.name === "purchase_import_read");
    const guidance = writer?.description.split("\n\n")[0] ?? "";
    expect(writer?.description).toContain(
      "mcp__cubby__purchase_import, action mail_resolve",
    );
    expect(writer?.description).toContain("Its input is {disposition}.");
    expect(writer?.description).toContain("identity_ambiguity");
    expect(writer?.description).toContain("waitingOn");
    expect(writer?.description).toContain(
      "{kind:'dismissed_non_actionable', category, reason}",
    );
    expect(writer?.description).toContain(
      mailDismissalCategory.options.join(", "),
    );
    expect(writer?.description).toContain(
      "Never dismiss orders, payments, shipments, cancellations, returns, refunds or ambiguous evidence.",
    );
    expect(writer?.description).not.toMatch(
      /source_held|transient_failure|member_decision|attempt_limit/,
    );
    expect(guidance).not.toMatch(/\bunrelated\b/i);
    for (const category of mailDismissalCategory.options) {
      expect(
        mailResolveInput.safeParse({
          mailboxId: "synthetic@example.invalid",
          messageId: "msg-synthetic-1",
          checksum: "a".repeat(64),
          disposition: {
            kind: "dismissed_non_actionable",
            category,
            reason: "Synthetic non-actionable notice.",
          },
        }).success,
      ).toBe(true);
    }
    expect(writer?.inputSchema).toMatchObject({
      properties: {
        action: {
          enum: expect.arrayContaining([
            "prepare",
            "commit",
            "mail_resolve",
            "describe",
          ]),
        },
      },
    });
    expect(reader?.inputSchema).toMatchObject({
      properties: {
        action: { enum: expect.not.arrayContaining(["mail_resolve"]) },
      },
    });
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
