import { NO_PAYMENT_FOUND_PAGE_SIZE } from "@cubby/schemas/no-payment-found";
import { testShortcode } from "@cubby/schemas/testing";
import { McpServer } from "@modelcontextprotocol/server";
import { describe, expect, it } from "vite-plus/test";

import { callMcpTool, observedMcpRuntime } from "../testing/mcp-test-utils";
import { listMcpToolCatalog } from "./server";
import { MCP_TOOL_BINDINGS, MCP_TOOL_DECLARATIONS } from "./tool-bindings";
import { describeMcpActions } from "./tools/progressive-disclosure";
import { compiledMcpTools, registerMcpTools } from "./tools/tool-registration";

describe("Purchase story MCP actions", () => {
  it("publishes finance_read.no_payment_found with cursor paging and totalCount", async () => {
    const catalog = await listMcpToolCatalog();
    const financeRead = catalog.tools.find(
      (tool) => tool.name === "finance_read",
    );
    expect(financeRead?.annotations?.readOnlyHint).toBe(true);
    const compiled = compiledMcpTools(MCP_TOOL_BINDINGS, MCP_TOOL_DECLARATIONS);
    const financeTool = compiled.find((tool) => tool.name === "finance_read");
    if (!financeTool) throw new Error("Missing finance_read tool");

    const described = describeMcpActions(financeTool, ["no_payment_found"]);
    const inputSchema = JSON.stringify(described.actions[0]?.inputSchema);
    expect(inputSchema).toContain('"dateFrom"');
    expect(inputSchema).toContain('"dateTo"');
    expect(inputSchema).toContain('"cursor"');
    expect(inputSchema).toContain('"pageSize"');
    expect(inputSchema).not.toContain('"page"');

    const requestedPages: number[] = [];
    const totalOrders = NO_PAYMENT_FOUND_PAGE_SIZE + 2;
    const server = new McpServer({ name: "test", version: "1.0.0" });
    registerMcpTools(server, MCP_TOOL_BINDINGS, MCP_TOOL_DECLARATIONS, {
      ...observedMcpRuntime({}),
      dispatchOperation: async (_principal, request) => {
        expect(request.operation).toBe("purchase.noPaymentFound");
        const page = (request.input as { page?: number }).page ?? 1;
        requestedPages.push(page);
        const start = (page - 1) * NO_PAYMENT_FOUND_PAGE_SIZE;
        const remaining = Math.max(
          0,
          Math.min(NO_PAYMENT_FOUND_PAGE_SIZE, totalOrders - start),
        );
        return {
          kind: "query" as const,
          result: {
            ok: true as const,
            data: {
              count: totalOrders,
              totalCents: totalOrders * 1000,
              orders: Array.from({ length: remaining }, (_, index) => ({
                id: testShortcode("purchase", `order-${start + index}`),
                name: `Synthetic order ${start + index + 1}`,
                date: "2027-01-01",
                cents: 1000,
              })),
            },
          },
        };
      },
    });

    const first = await callMcpTool(server, "finance_read", {
      action: "no_payment_found",
      input: { dateFrom: "2027-01-01", dateTo: "2027-01-31" },
    });
    expect(first.isError).not.toBe(true);
    const firstBody = first.structuredContent as {
      count: number;
      totalCents: number;
      totalCount: number;
      orders: Array<{ id: string }>;
      nextCursor: string | null;
    };
    expect(firstBody.count).toBe(totalOrders);
    expect(firstBody.totalCount).toBe(totalOrders);
    expect(firstBody.totalCents).toBe(totalOrders * 1000);
    expect(firstBody.orders).toHaveLength(NO_PAYMENT_FOUND_PAGE_SIZE);
    expect(firstBody.nextCursor).toBeTruthy();

    const second = await callMcpTool(server, "finance_read", {
      action: "no_payment_found",
      input: {
        dateFrom: "2027-01-01",
        dateTo: "2027-01-31",
        cursor: firstBody.nextCursor,
      },
    });
    expect(second.isError).not.toBe(true);
    const secondBody = second.structuredContent as {
      orders: Array<{ id: string }>;
      nextCursor: string | null;
    };
    expect(secondBody.orders).toHaveLength(2);
    expect(secondBody.nextCursor).toBeNull();
    expect(requestedPages).toEqual([1, 2]);
  });

  it("publishes entity_read.stored_record as read-only and strict on { entity, id }", async () => {
    const compiled = compiledMcpTools(MCP_TOOL_BINDINGS, MCP_TOOL_DECLARATIONS);
    const entityRead = compiled.find((tool) => tool.name === "entity_read");
    if (!entityRead) throw new Error("Missing entity_read tool");
    expect(MCP_TOOL_BINDINGS.entity_read.readOnly).toBe(true);

    const described = describeMcpActions(
      entityRead,
      ["stored_record"],
      undefined,
      { entity: "shopOrder" },
    );
    expect(described.actions).toHaveLength(1);
    expect(JSON.stringify(described.actions[0]?.inputSchema)).toContain(
      '"shopOrder"',
    );

    const action = entityRead.actions.get("stored_record");
    if (!action) throw new Error("Missing entity_read.stored_record");
    expect(
      action.input.safeParse({
        entity: "shopOrder",
        id: testShortcode("shopOrder", "synthetic-shop-order"),
      }).success,
    ).toBe(true);
    expect(
      action.input.safeParse({
        entity: "shopOrder",
        id: testShortcode("shopOrder", "synthetic-shop-order"),
        extraKey: true,
      }).success,
    ).toBe(false);
  });
});
