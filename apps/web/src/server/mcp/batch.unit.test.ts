import type { McpToolCallEvent } from "@cubby/schemas/telemetry";
import { McpServer } from "@modelcontextprotocol/server";
import { fromAny } from "@total-typescript/shoehorn";
import { describe, expect, it, vi } from "vite-plus/test";
import { z } from "zod";

import { MCP_ACTION_OVERRIDES } from "~/contracts/mcp-tools";
import { createDatabase } from "~/server/db/database-runtime";
import { withErrorReporting } from "~/server/errors/report-error";
import { MCP_TOOL_DEADLINE_MS } from "~/server/http/authenticate";
import { bindMemberPiPrincipal } from "~/server/mcp/member-pi-gate";

import {
  callMcpTool,
  mcpTestPrincipal,
  registerTestTool,
} from "../testing/mcp-test-utils";
import { batchOutputSchema, runMcpBatch } from "./batch";
import { createMcpServer } from "./server";
import { installToolCallTelemetryHandler } from "./tools/tool-call-telemetry";

const itemInputSchema = z.object({
  id: z.string(),
  fail: z.boolean().optional(),
});
const itemOutputSchema = z.object({
  id: z.string(),
  value: z.number(),
});
const batchResultSchema = z.object({
  summary: z.object({
    requested: z.number(),
    succeeded: z.number(),
    failed: z.number(),
  }),
  results: z.array(
    z.discriminatedUnion("status", [
      z.object({
        index: z.number(),
        status: z.literal("succeeded"),
        reference: z.string(),
        item: itemOutputSchema.optional(),
      }),
      z.object({
        index: z.number(),
        status: z.literal("failed"),
        error: z.object({
          message: z.string(),
          code: z.string().optional(),
          reason: z.string().optional(),
        }),
      }),
    ]),
  ),
});

function createBatchServer(): McpServer {
  const server = new McpServer({ name: "batch-test", version: "1.0.0" });
  registerTestTool(server, {
    name: "process_items",
    kind: "mutation",
    input: itemInputSchema,
    output: itemOutputSchema,
    spec: {
      batch: { reference: (item) => itemOutputSchema.parse(item).id },
    },
    run: async (_context, item) => {
      if (item.fail) throw new Error(`Cannot process ${item.id}`);
      return { id: `result-${item.id}`, value: item.id.length };
    },
  });
  return server;
}

describe("MCP batch actions", () => {
  it.each([
    { scenario: "independent updates", expected: 4 },
    {
      scenario: "duplicate target",
      entity: "product",
      id: "first",
      expected: 1,
    },
    { scenario: "create", action: "create", expected: 1 },
    { scenario: "non-opt-in", optIn: false, expected: 1 },
    ...[
      "purchase",
      "expense",
      "financialTransaction",
      "financialAccount",
      "sourceTransactionRecord",
      "vendor",
      "ledgerTransfer",
      "shipment",
    ].map((entity) => ({ scenario: entity, entity, expected: 1 })),
  ])(
    "bounds mutation concurrency for $scenario",
    async (test: {
      action?: string;
      entity?: string;
      id?: string;
      optIn?: boolean;
      expected: number;
    }) => {
      const last = {
        action: test.action ?? "update",
        entity: test.entity ?? "product",
        id: test.id ?? "last",
      };
      const items = ["first", "second", "third", "fourth"].map((id) => ({
        action: "update",
        entity: "product",
        id,
      }));
      items.push(last);
      let active = 0;
      let peak = 0;
      const output = await runMcpBatch(
        {
          name: "entity.commands",
          key: "commands",
          itemInput: z.object({
            action: z.string(),
            entity: z.string(),
            id: z.string(),
          }),
          itemOutput: itemOutputSchema,
          reference: (item) => item.id,
          mutation: true,
          allowConcurrentMutations: test.optIn ?? true,
          run: async (item, _principal, _detail, index) => {
            peak = Math.max(peak, ++active);
            await new Promise((resolve) =>
              setTimeout(resolve, index === 0 ? 20 : 1),
            );
            active--;
            return { id: item.id, value: index };
          },
        },
        { items, resultDetail: "full", execution: undefined },
        mcpTestPrincipal({}),
      );
      expect(peak).toBe(test.expected);
      expect(output.results).toEqual(
        items.map(({ id }, index) => ({
          index,
          status: "succeeded",
          reference: id,
          item: { id, value: index },
        })),
      );
    },
  );

  it.each([
    { scenario: "independent presigns", action: "create_file_upload", peak: 2 },
    {
      scenario: "presigns in a shared transaction",
      action: "create_file_upload",
      transaction: true,
      peak: 1,
    },
    {
      scenario: "attachments in a shared transaction",
      transaction: true,
      peak: 1,
    },
    { scenario: "duplicate staged uploads", uploadId: "IMG-2222", peak: 1 },
    { scenario: "repeated cover replacement", entityId: "CKB-2222", peak: 1 },
    {
      scenario: "repeated attachment key",
      idempotencyKey: "attachment",
      peak: 1,
    },
    { scenario: "distinct staged uploads in one gallery", peak: 2 },
  ])("bounds image batch concurrency for $scenario", async (test) => {
    const db = createDatabase(() =>
      fromAny({ client: test.transaction ? { rollback() {} } : {} }),
    );
    const principal = mcpTestPrincipal({
      db,
      headers: new Headers({ "idempotency-key": "photo-batch" }),
    });
    const items = ["IMG-2222", test.uploadId ?? "IMG-3333"].map((uploadId) => ({
      entityId: test.entityId ?? "MEL-2222",
      idempotencyKey: test.idempotencyKey,
      uploadId,
    }));
    let active = 0;
    let peak = 0;
    const output = await runMcpBatch(
      {
        name: `image.${test.action ?? "attach_file"}`,
        key: "items",
        mutation: true,
        itemInput: z.object({
          entityId: z.string(),
          uploadId: z.string(),
          idempotencyKey: z.string().optional(),
        }),
        itemOutput: itemOutputSchema,
        reference: (item) => item.id,
        run: async (_item, member, _detail, index) => {
          peak = Math.max(peak, ++active);
          await new Promise((resolve) =>
            setTimeout(resolve, index === 0 ? 10 : 1),
          );
          active--;
          return {
            id: member.context.headers.get("idempotency-key"),
            value: index,
          };
        },
      },
      { items, resultDetail: "summary", execution: undefined },
      principal,
    );
    expect(peak).toBe(test.peak);
    expect(output.results).toEqual(
      [0, 1].map((index) => ({
        index,
        status: "succeeded",
        reference: `photo-batch/${index}`,
      })),
    );
  });

  it("emits command entity attribution for an ordinary write", async () => {
    const emit = vi.fn((_event: McpToolCallEvent) => undefined);
    // Attribution precedes context resolution; no database is supplied, so
    // this checks the production telemetry boundary without executing a write.
    await callMcpTool(
      createMcpServer(),
      "entity",
      {
        action: "commands",
        input: {
          commands: [
            {
              action: "update",
              entity: "product",
              id: "PRD-4K7M",
              data: { brandId: "VEN-4K7M" },
            },
          ],
        },
      },
      {},
      {
        telemetry: {
          identity: {
            userId: "user_1",
            clientId: "test",
            surface: "external_mcp",
          },
          emit,
        },
      },
    );
    expect(emit).toHaveBeenCalledWith(
      expect.objectContaining({ toolName: "entity", entity: "product" }),
    );
  });

  it("passes parsed dates to batch members", async () => {
    const server = new McpServer({ name: "batch-test", version: "1.0.0" });
    const input = z.object({
      entityId: z.string(),
      observedAt: z.coerce.date(),
    });
    const run = vi.fn(
      async (_context: unknown, item: z.output<typeof input>) => ({
        id: item.entityId,
        value: 1,
      }),
    );
    registerTestTool(server, {
      name: "attach_files",
      kind: "mutation",
      input,
      output: itemOutputSchema,
      spec: {
        batch: { reference: (item) => itemOutputSchema.parse(item).id },
        telemetryEntity: (item) =>
          MCP_ACTION_OVERRIDES["image.attachFile"].telemetryEntity!(
            input.parse(item),
          ),
      },
      run,
    });

    const response = await callMcpTool(server, "attach_files", {
      action: "run",
      input: {
        items: [
          {
            entityId: "PRD-4K7M",
            observedAt: "2026-07-20T12:00:00.000Z",
          },
        ],
      },
    });

    expect(response.isError).not.toBe(true);
    expect(run).toHaveBeenCalledOnce();
    expect(run.mock.calls[0]?.[1].observedAt).toBeInstanceOf(Date);
    expect(batchResultSchema.parse(response.structuredContent).summary).toEqual(
      { requested: 1, succeeded: 1, failed: 0 },
    );
  });

  it("attributes a mixed-entity attach batch to each entity while counting one call", async () => {
    const server = new McpServer({ name: "batch-test", version: "1.0.0" });
    const input = z.object({ entityId: z.string() });
    registerTestTool(server, {
      name: "attach_files",
      kind: "mutation",
      input,
      output: itemOutputSchema,
      spec: {
        batch: { reference: (item) => itemOutputSchema.parse(item).id },
        telemetryEntity: (item) =>
          MCP_ACTION_OVERRIDES["image.attachFile"].telemetryEntity!(
            input.parse(item),
          ),
      },
      run: async (_context, item) => ({ id: item.entityId, value: 1 }),
    });
    installToolCallTelemetryHandler(server);
    const emit = vi.fn((_event: McpToolCallEvent) => undefined);

    await callMcpTool(
      server,
      "attach_files",
      {
        action: "run",
        input: {
          items: [
            { entityId: "PRD-4K7M" },
            { entityId: "LOC-4K7M" },
            { entityId: "PRD-7QXR" },
          ],
        },
      },
      {},
      {
        telemetry: {
          identity: {
            userId: "user_1",
            clientId: null,
            surface: "external_mcp",
          },
          emit,
        },
      },
    );

    const [call, further, ...rest] = emit.mock.calls.map(([event]) => event);
    expect(rest).toEqual([]);
    expect(call).toMatchObject({ toolName: "attach_files", entity: "product" });
    expect(call).not.toHaveProperty("attributionOnly");
    expect(further).toMatchObject({
      toolName: "attach_files",
      entity: "location",
      attributionOnly: true,
    });
    expect(further).not.toHaveProperty("durationMs");
    expect(further?.eventId).not.toBe(call?.eventId);
  });

  it("preserves distinct capture references through the MCP batch output schema", async () => {
    const capture = vi.fn(() => crypto.randomUUID());
    const response = await withErrorReporting(
      () =>
        callMcpTool(
          createBatchServer(),
          "process_items",
          {
            action: "run",
            input: {
              items: [
                { id: "first", fail: true },
                { id: "second", fail: true },
              ],
            },
          },
          {},
        ),
      new Headers({ "cf-ray": "0a1b2c3d4e5f6071-SJC" }),
      capture,
    );
    const result = z
      .object({
        results: z.array(
          z.object({
            error: z.object({
              requestId: z.string(),
              diagnostics: z.object({
                sentryEventId: z.string(),
                batchIndex: z.number(),
                cfRayId: z.string(),
              }),
            }),
          }),
        ),
      })
      .parse(response.structuredContent);
    expect(
      result.results.map((item) => item.error.diagnostics.batchIndex),
    ).toEqual([0, 1]);
    expect(
      new Set(
        result.results.map((item) => item.error.diagnostics.sentryEventId),
      ).size,
    ).toBe(2);
    expect(
      result.results.every(
        (item) => item.error.diagnostics.cfRayId === "0a1b2c3d4e5f6071-SJC",
      ),
    ).toBe(true);
    expect(capture).toHaveBeenCalledTimes(2);
  });

  it("returns stable references and nested per-item failures", async () => {
    const response = await callMcpTool(
      createBatchServer(),
      "process_items",
      {
        action: "run",
        input: {
          items: [{ id: "a" }, { id: "blocked", fail: true }, { id: "ccc" }],
        },
      },
      {},
    );

    expect(batchResultSchema.parse(response.structuredContent)).toEqual({
      summary: { requested: 3, succeeded: 2, failed: 1 },
      results: [
        { index: 0, status: "succeeded", reference: "result-a" },
        {
          index: 1,
          status: "failed",
          error: {
            message: "Cannot process blocked",
            code: "INTERNAL_SERVER_ERROR",
            reason: "UNKNOWN_ERROR",
          },
        },
        { index: 2, status: "succeeded", reference: "result-ccc" },
      ],
    });
  });

  it("runs read items two at a time and keeps request order", async () => {
    let active = 0;
    let peak = 0;
    const server = new McpServer({ name: "batch-read", version: "1.0.0" });
    registerTestTool(server, {
      name: "read_items",
      kind: "query",
      input: itemInputSchema,
      output: itemOutputSchema,
      spec: { batch: { reference: (item) => itemOutputSchema.parse(item).id } },
      run: async (_context, item) => {
        peak = Math.max(peak, ++active);
        // A later item finishes first, so positional order is not finish order.
        await new Promise((resolve) =>
          setTimeout(resolve, 10 / item.id.length),
        );
        active--;
        return { id: item.id, value: item.id.length };
      },
    });

    const response = await callMcpTool(
      server,
      "read_items",
      {
        action: "run",
        input: { items: [{ id: "a" }, { id: "bb" }, { id: "ccc" }] },
      },
      {},
    );

    expect(peak).toBe(2);
    expect(batchResultSchema.parse(response.structuredContent).results).toEqual(
      [
        { index: 0, status: "succeeded", reference: "a" },
        { index: 1, status: "succeeded", reference: "bb" },
        { index: 2, status: "succeeded", reference: "ccc" },
      ],
    );
  });

  it("distinguishes omitted batch reads from work that never starts", async () => {
    const bigPayload = z.object({ id: z.string(), body: z.string() });
    const items = Array.from({ length: 8 }, (_, index) => ({
      id: `item-${index}`,
    }));
    const run = vi.fn(async (item: { id: string }) => ({
      id: item.id,
      body: "x".repeat(350),
    }));
    const output = await runMcpBatch(
      {
        name: "entity_read.get",
        key: "items",
        itemInput: z.object({ id: z.string() }),
        itemOutput: bigPayload,
        reference: (item) => item.id,
        mutation: false,
        maxOutputBytes: 1_200,
        runMany: async (batch) =>
          batch.map((item, index) =>
            index < 6
              ? {
                  ok: true as const,
                  produced: { id: item.id, body: "x".repeat(350) },
                }
              : undefined,
          ),
        run,
      },
      { items, resultDetail: "full", execution: undefined },
      mcpTestPrincipal({}),
    );

    expect(
      Buffer.byteLength(JSON.stringify(output), "utf8"),
    ).toBeLessThanOrEqual(1_200);
    expect(output.summary.succeeded).toBeGreaterThanOrEqual(1);
    expect(output.summary.succeeded).toBeLessThan(items.length);
    expect(output.summary.omitted).toBe(6 - output.summary.succeeded);
    expect(output.summary.notStarted).toBe(2);
    expect(output.results[0]?.status).toBe("succeeded");
    expect(output.results[5]).toEqual({ index: 5, status: "omitted" });
    expect(output.results[6]).toEqual({ index: 6, status: "not_started" });
    expect(output.results[7]).toEqual({ index: 7, status: "not_started" });
    expect(run).not.toHaveBeenCalled();
    expect(batchOutputSchema(bigPayload).parse(output)).toEqual(output);
  });

  it("skips runMany for delegated and Member Pi principals on read batches", async () => {
    const runMany = vi.fn(async () => null);
    const run = vi.fn(async (item: { id: string }) => ({
      id: item.id,
      value: item.id.length,
    }));
    const config = {
      name: "entity_read.get",
      key: "items",
      itemInput: z.object({ id: z.string() }),
      itemOutput: itemOutputSchema,
      reference: (item: z.output<typeof itemOutputSchema>) => item.id,
      mutation: false,
      runMany,
      run,
    };
    const items = [{ id: "aa" }, { id: "bbb" }];

    const delegatedPrincipal = {
      ...mcpTestPrincipal({}),
      delegation: {
        grantId: "grant-1",
        runId: "00000000-0000-0000-0000-000000000001",
      },
    };
    const delegatedOut = await runMcpBatch(
      config,
      { items, resultDetail: "full", execution: undefined },
      delegatedPrincipal,
    );
    expect(runMany).not.toHaveBeenCalled();
    expect(run).toHaveBeenCalledTimes(2);
    expect(delegatedOut.summary).toEqual({
      requested: 2,
      succeeded: 2,
      failed: 0,
    });

    run.mockClear();
    const memberPiPrincipal = bindMemberPiPrincipal(mcpTestPrincipal({}), {
      run: "RUN-ABCD",
      leased: new Set(),
      stillLeased: async () => true,
      tainted: async () => false,
      stage: async () => {
        throw new Error("unused");
      },
      snapshot: async () => null,
      recordAuto: async () => "chg",
      failAuto: async () => {},
    });
    await runMcpBatch(
      config,
      { items, resultDetail: "full", execution: undefined },
      memberPiPrincipal,
    );
    expect(runMany).not.toHaveBeenCalled();
    expect(run).toHaveBeenCalledTimes(2);
  });

  it("stops starting items when batch budget expires", async () => {
    const now = vi.spyOn(Date, "now");
    let current = 1_000_000;
    now.mockImplementation(() => current);
    try {
      const seen: number[] = [];
      const output = await runMcpBatch(
        {
          name: "entity_read.get",
          key: "items",
          itemInput: z.object({ id: z.string() }),
          itemOutput: itemOutputSchema,
          reference: (item) => item.id,
          mutation: false,
          runMany: async (items, context) => {
            const out = items.map(() => undefined) as Array<
              { ok: true; produced: unknown } | undefined
            >;
            // Group 0 runs inside budget, then clock jumps past the read deadline margin.
            const deadline = current + MCP_TOOL_DEADLINE_MS.read;
            if (context.hasBudget?.() ?? true) {
              out[0] = { ok: true, produced: { id: items[0]!.id, value: 1 } };
              current = deadline - 1_000;
            }
            if (context.hasBudget?.() ?? true) {
              out[1] = { ok: true, produced: { id: items[1]!.id, value: 2 } };
            }
            return out;
          },
          run: async (item, _principal, _detail, index) => {
            seen.push(index);
            return { id: item.id, value: index };
          },
        },
        {
          items: [{ id: "first" }, { id: "second" }],
          resultDetail: "full",
          execution: undefined,
        },
        mcpTestPrincipal({}),
      );
      expect(seen).toEqual([]);
      expect(output.summary).toEqual({
        requested: 2,
        succeeded: 1,
        failed: 0,
        notStarted: 1,
      });
      expect(output.results[1]).toEqual({ index: 1, status: "not_started" });
    } finally {
      now.mockRestore();
    }
  });

  it("counts failure and summaryOutput bytes against maxOutputBytes", async () => {
    const started: number[] = [];
    const failedOutput = await runMcpBatch(
      {
        name: "entity_read.get",
        key: "items",
        itemInput: z.object({ id: z.string() }),
        itemOutput: itemOutputSchema,
        reference: (item) => item.id,
        mutation: false,
        maxOutputBytes: 40,
        run: async (_item, _principal, _detail, index) => {
          started.push(index);
          throw new Error("synthetic failure");
        },
      },
      {
        items: [{ id: "a" }, { id: "b" }, { id: "c" }, { id: "d" }],
        resultDetail: "full",
        execution: undefined,
      },
      mcpTestPrincipal({}),
    );
    expect(started.length).toBeLessThan(4);
    expect(failedOutput.results[0]?.status).toBe("failed");
    expect(failedOutput.results[3]).toEqual({
      index: 3,
      status: "not_started",
    });

    started.length = 0;
    const summaryOutput = await runMcpBatch(
      {
        name: "entity_read.get",
        key: "items",
        itemInput: z.object({ id: z.string() }),
        itemOutput: itemOutputSchema,
        summaryOutput: z.object({ reference: z.string() }),
        reference: (item) => item.id,
        mutation: false,
        maxOutputBytes: 150,
        run: async (_item, _principal, _detail, index) => {
          started.push(index);
          return { reference: "r".repeat(250) };
        },
      },
      {
        items: [{ id: "a" }, { id: "b" }, { id: "c" }, { id: "d" }],
        resultDetail: "summary",
        execution: undefined,
      },
      mcpTestPrincipal({}),
    );
    expect(started.length).toBeLessThan(4);
    expect(summaryOutput.results[0]?.status).toBe("succeeded");
    expect(summaryOutput.results[3]).toEqual({
      index: 3,
      status: "not_started",
    });
  });
});
