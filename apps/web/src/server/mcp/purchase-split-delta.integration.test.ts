/** The MCP result must report the cost checked inside the split transaction
 * even though the original is no longer readable when the tool returns. */
import type { UserId } from "@cubby/schemas/identifiers";
import { Client } from "@modelcontextprotocol/client";
import { CallToolResultSchema } from "@modelcontextprotocol/core";
import {
  type CallToolResult,
  InMemoryTransport,
} from "@modelcontextprotocol/server";
import { createRepoEntity } from "tooling/factories/repo";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { readExpense } from "~/domains/expense/server/repo/crud";
import { undoExpenseSplit } from "~/domains/purchase-money/server/repo/split-undo";
import { splitExpenseWithDeltaOut } from "~/domains/purchase/purchase.contract";
import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import type { EntityKernelContext } from "~/server/entity-kernel/adapter";
import {
  type AuthenticatedRequestContext,
  requireActor,
} from "~/server/http/request-context";
import { makeExpenseInput } from "~/server/testing/repo.fixtures";
import { createTestRequestContext } from "~/server/testing/request-context";

import { mcpTestPrincipal } from "../testing/mcp-test-utils";
import { createMcpServer } from "./server";
import type { ToolArguments } from "./tools/tool-registration";

async function callTool(
  name: string,
  args: ToolArguments,
  requestContext: AuthenticatedRequestContext,
  entityKernel: EntityKernelContext,
): Promise<CallToolResult> {
  const server = createMcpServer();
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "1.0.0" });

  const originalSend = clientTransport.send.bind(clientTransport);
  clientTransport.send = (message, options) =>
    originalSend(message, {
      ...options,
      authInfo: {
        token: "",
        clientId: "test",
        scopes: [],
        extra: {
          principal: mcpTestPrincipal(requestContext, { entityKernel }),
        },
      },
    });

  await Promise.all([
    server.connect(serverTransport),
    client.connect(clientTransport),
  ]);

  try {
    return CallToolResultSchema.parse(
      await client.callTool({ name, arguments: args }),
    );
  } finally {
    await Promise.allSettled([client.close(), server.close()]);
  }
}

function structured(result: CallToolResult) {
  return splitExpenseWithDeltaOut.parse(result.structuredContent);
}

function errorText(result: CallToolResult): string {
  return JSON.stringify(result.content);
}

function workflowContext(
  db: Parameters<typeof createTestRequestContext>[0],
  userId: UserId,
) {
  return requireActor(createTestRequestContext(db, { auth: { userId } }));
}

describe("finance.split_with_delta MCP action — originalCost/partsSum/delta", () => {
  const ctx = withTestDb();
  const caller = () => workflowContext(ctx.db, ctx.actor.userId);

  it("reports a zero delta when the parts sum exactly to the original", async () => {
    const { output: original } = await createRepoEntity(
      ctx,
      "expense",
      makeExpenseInput({
        name: "combo kit",
        cost: 100,
        vendor: "Split Delta Vendor",
        orderId: "SPLIT-DELTA-1",
      }),
    );

    const result = await callTool(
      "finance",
      {
        action: "split_with_delta",
        input: {
          expenseId: original.id,
          parts: [
            {
              name: "part a",
              cost: 70,
              lineKind: "principal",
              costType: "materials",
              trade: "other",
            },
            {
              name: "part b",
              cost: 30,
              lineKind: "principal",
              costType: "materials",
              trade: "other",
            },
          ],
        },
      },
      caller(),
      workflowContext(ctx.db, ctx.actor.userId),
    );

    // oxlint-disable-next-line vitest/valid-expect -- The second argument is an assertion label for this table-driven check.
    expect(result.isError, errorText(result)).not.toBe(true);
    const out = structured(result);
    expect(out.originalCost).toBe(100);
    expect(out.partsSum).toBe(100);
    expect(out.delta).toBe(0);
  });

  it("rejects a nonconserving split and preserves the original expense", async () => {
    const { output: original } = await createRepoEntity(
      ctx,
      "expense",
      makeExpenseInput({
        name: "partially refunded combo",
        cost: 100,
        vendor: "Split Delta Vendor",
        orderId: "SPLIT-DELTA-2",
      }),
    );

    const result = await callTool(
      "finance",
      {
        action: "split_with_delta",
        input: {
          expenseId: original.id,
          parts: [
            {
              name: "part a",
              cost: 70,
              lineKind: "principal",
              costType: "materials",
              trade: "other",
            },
            {
              name: "part b",
              cost: 15,
              lineKind: "principal",
              costType: "materials",
              trade: "other",
            },
          ],
        },
      },
      caller(),
      workflowContext(ctx.db, ctx.actor.userId),
    );

    expect(result.isError).toBe(true);
    expect(errorText(result)).toContain(
      "Split parts must conserve the original expense amount exactly.",
    );
    await expect(readExpense(ctx.db, original.id)).resolves.toMatchObject({
      id: original.id,
      name: "partially refunded combo",
      cost: 100,
    });
  });

  it("returns null originalCost/delta when the original has no recorded cost", async () => {
    const { output: original } = await createRepoEntity(
      ctx,
      "expense",
      makeExpenseInput({
        name: "uncosted combo",
        cost: null,
        vendor: "Split Delta Vendor",
        orderId: "SPLIT-DELTA-3",
      }),
    );

    const result = await callTool(
      "finance",
      {
        action: "split_with_delta",
        input: {
          expenseId: original.id,
          parts: [
            {
              name: "part a",
              cost: 5,
              lineKind: "principal",
              costType: "materials",
              trade: "other",
            },
            {
              name: "part b",
              cost: 5,
              lineKind: "principal",
              costType: "materials",
              trade: "other",
            },
          ],
        },
      },
      caller(),
      workflowContext(ctx.db, ctx.actor.userId),
    );

    // oxlint-disable-next-line vitest/valid-expect -- The second argument is an assertion label for this table-driven check.
    expect(result.isError, errorText(result)).not.toBe(true);
    const out = structured(result);
    expect(out.originalCost).toBeNull();
    expect(out.partsSum).toBe(10);
    expect(out.delta).toBeNull();
  });

  it.each(["allocation", "item_line"] as const)(
    "splits a %s with its Product quantity and keeps the original available for undo",
    async (lineBasis) => {
      const product = await insertFieldsFixture(ctx.db, "product", {
        name: "Synthetic Fastener Pack",
      });
      const { output: original } = await createRepoEntity(
        ctx,
        "expense",
        makeExpenseInput({
          name: "Synthetic Store lump",
          cost: 25,
          lineBasis,
          ...(lineBasis === "item_line" && {
            productId: product.shortcode,
            productQuantity: 1.25,
            productQuantityUnit: "lb",
          }),
          vendor: "Split Basis Vendor",
          orderId: "SPLIT-BASIS-1",
        }),
      );

      const result = await callTool(
        "finance",
        {
          action: "split_with_delta",
          input: {
            expenseId: original.id,
            lineBasis: "item_line",
            parts: [
              {
                name: "Fastener pack",
                cost: 22.5,
                lineKind: "principal",
                costType: "materials",
                trade: "other",
                productId: product.shortcode,
                productQuantity: lineBasis === "item_line" ? 1.25 : 1,
              },
              {
                name: "Sales tax",
                cost: 2.5,
                lineKind: "tax",
                costType: "materials",
                trade: null,
              },
            ],
          },
        },
        caller(),
        workflowContext(ctx.db, ctx.actor.userId),
      );

      // oxlint-disable-next-line vitest/valid-expect -- Assertion label for MCP tool check.
      expect(result.isError, errorText(result)).not.toBe(true);
      const out = structured(result);
      expect(out.delta).toBe(0);
      expect(out.splitId).toBeTruthy();
      expect(out.items.map((item) => item.lineBasis)).toEqual([
        "item_line",
        "item_line",
      ]);
      expect(
        (await readExpense(ctx.db, out.items[0]!.id))?.productQuantityUnit,
      ).toBe(lineBasis === "item_line" ? "lb" : null);

      const undone = await undoExpenseSplit(
        ctx.db,
        { expenseId: original.id, splitId: out.splitId! },
        ctx.actor,
      );
      expect(undone.replayed).toBe(false);
      const restored = await readExpense(ctx.db, original.id);
      expect(restored?.lineBasis).toBe(lineBasis);
      expect(restored?.productQuantityUnit).toBe(
        lineBasis === "item_line" ? "lb" : null,
      );
      expect(restored?.cost).toBe(25);
    },
  );

  it("refuses downgrading an item_line expense to allocation when splitting", async () => {
    const { output: original } = await createRepoEntity(
      ctx,
      "expense",
      makeExpenseInput({
        name: "Itemized combo",
        cost: 30,
        lineBasis: "item_line",
        vendor: "Split Basis Vendor",
        orderId: "SPLIT-BASIS-2",
      }),
    );

    const result = await callTool(
      "finance",
      {
        action: "split_with_delta",
        input: {
          expenseId: original.id,
          lineBasis: "allocation",
          parts: [
            {
              name: "Half A",
              cost: 15,
              lineKind: "principal",
              costType: "materials",
              trade: "other",
            },
            {
              name: "Half B",
              cost: 15,
              lineKind: "principal",
              costType: "materials",
              trade: "other",
            },
          ],
        },
      },
      caller(),
      workflowContext(ctx.db, ctx.actor.userId),
    );

    expect(result.isError).toBe(true);
    expect(errorText(result)).toMatch(/cannot be downgraded/i);
  });
});
