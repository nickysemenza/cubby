import { McpServer } from "@modelcontextprotocol/server";
import { describe, expect, it } from "vite-plus/test";

import { callMcpTool, observedMcpRuntime } from "../testing/mcp-test-utils";
import { listMcpToolCatalog } from "./server";
import { MCP_TOOL_BINDINGS, MCP_TOOL_DECLARATIONS } from "./tool-bindings";
import { describeMcpActions } from "./tools/progressive-disclosure";
import { compiledMcpTools, registerMcpTools } from "./tools/tool-registration";

describe("Work Checklists and Receipts MCP capabilities", () => {
  it("exposes activity_read.checklists and activity_read.receipts and dispatches cleanly", async () => {
    const catalog = await listMcpToolCatalog();
    const activityRead = catalog.tools.find(
      (tool) => tool.name === "activity_read",
    );
    expect(activityRead?.annotations?.readOnlyHint).toBe(true);

    const compiled = compiledMcpTools(MCP_TOOL_BINDINGS, MCP_TOOL_DECLARATIONS);
    const activityTool = compiled.find((tool) => tool.name === "activity_read");
    if (!activityTool) throw new Error("Missing activity_read tool");

    const described = describeMcpActions(activityTool, [
      "checklists",
      "receipts",
    ]);
    expect(described.actions.map((entry) => entry.action)).toEqual([
      "checklists",
      "receipts",
    ]);

    const dispatched: string[] = [];
    const server = new McpServer({ name: "test", version: "1.0.0" });
    registerMcpTools(server, MCP_TOOL_BINDINGS, MCP_TOOL_DECLARATIONS, {
      ...observedMcpRuntime({}),
      dispatchOperation: async (_principal, request) => {
        dispatched.push(request.operation);
        if (request.operation === "workQueue.checklists") {
          return {
            kind: "query" as const,
            result: {
              ok: true as const,
              data: {
                observedAt: "2027-01-01T18:00:00.000Z",
                totalTypes: 39,
                groups: [],
              },
            },
          };
        }
        return {
          kind: "query" as const,
          result: {
            ok: true as const,
            data: {
              observedAt: "2027-01-01T18:00:00.000Z",
              summary: {
                receiptCount: 0,
                knownCost: 0,
                includedInPlanCount: 0,
                notReportedCount: 0,
                noAiCallsCount: 0,
                totalRecordUses: 0,
                naiveDoubleCountedCost: 0,
              },
              items: [],
            },
          },
        };
      },
    });

    const checklistsResult = await callMcpTool(server, "activity_read", {
      action: "checklists",
      input: {},
    });
    expect(checklistsResult.isError).not.toBe(true);

    const receiptsResult = await callMcpTool(server, "activity_read", {
      action: "receipts",
      input: { pageSize: 10 },
    });
    expect(receiptsResult.isError).not.toBe(true);
    expect(dispatched).toEqual(["workQueue.checklists", "workQueue.receipts"]);
  });
});
