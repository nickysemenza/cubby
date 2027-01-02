import { NO_PAYMENT_FOUND_PAGE_SIZE } from "@cubby/schemas/no-payment-found";
import { testShortcode } from "@cubby/schemas/testing";
import { McpServer } from "@modelcontextprotocol/server";
import { describe, expect, it } from "vite-plus/test";

import { callMcpTool, observedMcpRuntime } from "../testing/mcp-test-utils";
import { MCP_TOOL_BINDINGS, MCP_TOOL_DECLARATIONS } from "./tool-bindings";
import { registerMcpTools } from "./tools/tool-registration";

describe("Purchase story MCP actions", () => {
  it("publishes finance_read.no_payment_found by cursor with totalCount", async () => {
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
});
