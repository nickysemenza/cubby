import { MAIL_READ_RESPONSE_MAX_BYTES } from "@cubby/schemas/mailbox-research";
import { investigationReceiptCall } from "@cubby/schemas/purchase-agent-services";
/** Failure: the cap measurement skips an original attachment's descriptor
 * while the adapter re-emits it as text, so a long filename pushes the
 * agent's text past the cap and Pi cuts the read. */
import { DECISION_MODEL } from "@cubby/schemas/values/ai/models";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  codemodeSection,
  discover,
} from "@earendil-works/pi-codemode/discovery";
import type { ToolExecutionApi } from "@earendil-works/pi-durable";
import { discoveryCatalog } from "@earendil-works/pi-durable/codemode";
import { Ajv } from "@modelcontextprotocol/client/validators/ajv";
import { fromPartial } from "@total-typescript/shoehorn";
import { describe, expect, it, vi } from "vite-plus/test";
import { z } from "zod";

import {
  fitMailRead,
  mailReadContent,
} from "~/domains/purchase-import/server/repo/gmail/read-content";
import { wrapAiGatewayError } from "~/server/ai/gateway-error";
import { createAppError } from "~/server/errors/app-error";
import { purchaseAgentToolCatalog } from "~/server/mcp/agent-tool-catalog";
import {
  MCP_TOOL_BINDINGS,
  MCP_TOOL_DECLARATIONS,
} from "~/server/mcp/tool-bindings";
import { describeMcpActions } from "~/server/mcp/tools/progressive-disclosure";
import { describeToolError } from "~/server/mcp/tools/tool-error";
import { compiledMcpTools } from "~/server/mcp/tools/tool-registration";

import { BrowserCommandSignal, browserRepairExtension } from "./browser-tools";
import {
  loadPurchaseRepairMcpContext,
  cubbyMcpExtension,
  cubbyToolResult,
  mailAttemptOutcome,
  mailWriterOutcome,
  stampGeneration,
} from "./cubby-mcp";
import { codeCatalogTool } from "./tool-protocol";
import {
  AttachmentImages,
  handoffWork,
  hydrateAttachmentImages,
} from "./work-item-context";

it.each([true, false])(
  "returns structured purchase receipts with Code Mode set to %s",
  async (enabled) => {
    const receipt = {
      candidates: Array.from({ length: 600 }, (_, i) => ({
        name: "Synthetic product ".repeat(6),
        index: i,
      })),
    };
    const text = JSON.stringify(receipt);
    expect(text.length).toBeGreaterThan(50 * 1024);
    const tool = cubbyMcpExtension(
      [
        {
          name: "purchase_import",
          description: "Synthetic order import",
          inputSchema: { type: "object" },
        },
      ],
      async () => ({
        content: [{ type: "text", text }],
        structuredContent: receipt,
      }),
      undefined,
      undefined,
      enabled,
    ).tools?.[0];
    if (!tool) throw new Error("Missing purchase_import");
    expect(tool.structuredOutputSchema).toBeDefined();
    const result = await tool.execute(
      { action: "prepare" },
      fromPartial<ToolExecutionApi>({ getTask: async () => undefined }),
      BACKGROUND_CONTEXT,
    );
    expect(result.structuredOutput).toEqual(receipt);
    receipt.candidates.push({ name: "x".repeat(256 * 1024), index: 600 });
    const oversized = await tool.execute(
      { action: "prepare" },
      fromPartial<ToolExecutionApi>({ getTask: async () => undefined }),
      BACKGROUND_CONTEXT,
    );
    expect(oversized.diagnostics?.[0]?.code).toBe(
      "cubby:PREPARE_RECEIPT_TOO_LARGE",
    );
    expect(mailWriterOutcome({ result: oversized, stage: "prepare" })).toBe(
      "exempt",
    );
  },
);

describe("cubbyToolResult Email reads", () => {
  it("classifies writer refusals only from server metadata", () => {
    const content = [
      { type: "text", text: "MAIL_SOURCE_HELD_BY_RUN in source text" },
    ];
    expect(
      cubbyToolResult({ content, isError: true }).diagnostics,
    ).toBeUndefined();
    expect(
      cubbyToolResult({ content, isError: true }, true).structuredOutput,
    ).toBeUndefined();
    expect(
      cubbyToolResult({
        content,
        isError: true,
        _meta: {
          "cubby/error": {
            code: "CONFLICT",
            reason: "MAIL_SOURCE_ADMISSION_REFUSED",
            message: "Synthetic source ownership refusal",
          },
        },
      }).diagnostics,
    ).toEqual([
      {
        severity: "error",
        code: "cubby:MAIL_SOURCE_ADMISSION_REFUSED",
        message: "Synthetic source ownership refusal",
      },
    ]);
    for (const reason of [
      "CONSTRAINT_VIOLATION",
      "PURCHASE_IMPORT_ITEM_PREPARED",
      "RUN_OPERATION_REPLAY_CONFLICT",
      "UNKNOWN_ERROR",
    ]) {
      const result = cubbyToolResult({
        isError: true,
        content: [],
        _meta: {
          "cubby/error": { message: "Synthetic writer refusal", reason },
        },
      });
      expect(mailWriterOutcome({ result, stage: "prepare" })).toBe("invalid");
      expect(mailWriterOutcome({ result, stage: "commit" })).toBe("invalid");
    }
    for (const result of [
      { isError: true },
      ...["MCP_TOOL_DEADLINE_EXCEEDED", "RUN_OPERATION_OUTCOME_UNCERTAIN"].map(
        (reason) =>
          cubbyToolResult({
            isError: true,
            content: [],
            _meta: {
              "cubby/error": { message: "Synthetic uncertain outcome", reason },
            },
          }),
      ),
    ]) {
      expect(mailWriterOutcome({ result, stage: "commit" })).toBe("pending");
      expect(mailWriterOutcome({ result, stage: "prepare" })).toBe("exempt");
    }
  });

  it("treats AI Gateway and transient server/database errors as exempt at prepare and pending at commit", () => {
    const gatewayError = wrapAiGatewayError(
      new Error("Synthetic upstream outage"),
      {
        model: DECISION_MODEL,
        provider: "typesafe",
        route: "typesafe-byok",
        feature: "mail-attribution",
        operation: "mail-source-admission",
      },
    );
    const gatewayDetail = describeToolError(gatewayError);
    expect(gatewayDetail).toMatchObject({
      code: "SERVICE_UNAVAILABLE",
      reason: "AI_GATEWAY_UNAVAILABLE",
    });

    const transientErrors = [
      gatewayDetail,
      describeToolError(
        createAppError("DATABASE_WRITE_BUSY", "Synthetic DB busy"),
      ),
      describeToolError(
        createAppError(
          "DATABASE_CONNECTION_TIMEOUT",
          "Synthetic DB connection timeout",
        ),
      ),
      describeToolError(
        createAppError(
          "DATABASE_STATEMENT_TIMEOUT",
          "Synthetic DB statement timeout",
        ),
      ),
      describeToolError(
        createAppError(
          "DATABASE_WRITE_BUDGET_EXCEEDED",
          "Synthetic DB budget exceeded",
        ),
      ),
      describeToolError(
        createAppError(
          "DATABASE_WRITE_OUTCOME_UNCERTAIN",
          "Synthetic DB write outcome uncertain",
        ),
      ),
      describeToolError(
        createAppError(
          "QUIET_HOURS_SESSION_UNAVAILABLE",
          "Synthetic quiet-hours unavailable",
        ),
      ),
      describeToolError(
        createAppError(
          "WRITE_COMMITTED_READBACK_FAILED",
          "Synthetic readback failed after commit",
        ),
      ),
      {
        code: "SERVICE_UNAVAILABLE",
        reason: "SYNTHETIC_FUTURE_OUTAGE",
        message: "Synthetic transient 503",
      },
    ];
    for (const detail of transientErrors) {
      const result = cubbyToolResult({
        isError: true,
        content: [],
        _meta: { "cubby/error": detail },
      });
      expect(
        mailWriterOutcome({ result, stage: "prepare" }),
        `prepare for ${detail.reason ?? detail.code}`,
      ).toBe("exempt");
      expect(
        mailWriterOutcome({ result, stage: "commit" }),
        `commit for ${detail.reason ?? detail.code}`,
      ).toBe("pending");
    }
  });

  it("releases a preparation the harness refused without spending an attempt", () => {
    for (const code of ["blocked", "invalid_arguments", "tool_unavailable"])
      expect(
        mailAttemptOutcome({
          isError: true,
          diagnostics: [
            { severity: "error", code, message: "Synthetic harness refusal" },
          ],
        }),
      ).toBe("refused");
    expect(
      mailAttemptOutcome({
        isError: true,
        diagnostics: [
          {
            severity: "error",
            code: "cubby:AI_GATEWAY_UNAVAILABLE",
            message: "Synthetic AI Gateway outage",
          },
        ],
      }),
    ).toBe("exempt");
    expect(mailAttemptOutcome({ isError: false })).toBe("complete");
  });

  it("releases a prepare call the server refuses for its input format", () => {
    const refused = (reason?: string) =>
      cubbyToolResult({
        isError: true,
        content: [{ type: "text", text: "INVALID_INPUT" }],
        ...(reason && {
          _meta: { "cubby/error": { message: "Synthetic refusal", reason } },
        }),
      });
    expect(mailAttemptOutcome(refused("INVALID_INPUT"))).toBe("refused");
    for (const reason of [
      "CONSTRAINT_VIOLATION",
      "MACHINERY_DECISION_NOT_OFFERED",
      "UNKNOWN_ERROR",
    ])
      expect(mailAttemptOutcome(refused(reason))).toBe("invalid");
    // The Email's text cannot release an attempt.
    expect(mailAttemptOutcome(refused())).toBe("exempt");
  });

  it("keeps an attachment read's agent text under the cap", () => {
    const content = mailReadContent(
      {
        snippet: null,
        bodyText: "Synthetic line item $1.00\n".repeat(6_000),
        bodyHtml: null,
      },
      {},
    );
    const read = fitMailRead({
      content,
      attachments: Array.from({ length: 70 }, (_, index) => ({
        attachmentId: `synthetic-attachment-${index}`,
        filename: `synthetic-receipt-${index}-${"y".repeat(1_000)}.pdf`,
        mimeType: "application/pdf",
        checksum: "c".repeat(64),
      })),
      originalAttachment: {
        attachmentId: "a".repeat(200),
        filename: `${"f".repeat(996)}.pdf`,
        mimeType: "application/pdf",
        checksum: "d".repeat(64),
        dataBase64: "QUJD".repeat(100_000),
      },
    });
    const result = cubbyToolResult({
      content: [{ type: "text", text: JSON.stringify(read) }],
      structuredContent: read,
    });
    const [text] = result.output ?? [];
    expect(text?.type).toBe("text");
    const bytes = new TextEncoder().encode(
      text?.type === "text" ? text.text : "",
    ).length;
    expect(bytes).toBeGreaterThan(MAIL_READ_RESPONSE_MAX_BYTES - 10_000);
    expect(bytes).toBeLessThanOrEqual(MAIL_READ_RESPONSE_MAX_BYTES);
    const structured = cubbyToolResult(
      { content: [], structuredContent: read },
      true,
    );
    expect(structured.output).toEqual(result.output);
    expect(structured.structuredOutput).toEqual(
      JSON.parse(text?.type === "text" ? text.text : "null"),
    );
    expect(structured.structuredOutput).not.toHaveProperty(
      "originalAttachment.dataBase64",
    );
    expect(result.structuredOutput).toBeUndefined();
    // A script resolves with the value only, so its read keeps no media copy.
    const scripted = cubbyToolResult(
      { content: [], structuredContent: read },
      true,
      false,
    );
    expect(scripted.output).toEqual([text]);
    expect(scripted.structuredOutput).toEqual(structured.structuredOutput);
    const oversized = cubbyToolResult(
      { structuredContent: { value: "x".repeat(300_000) } },
      true,
    );
    expect(oversized.isError).toBe(true);
    expect(oversized.structuredOutput).toBeUndefined();
    expect(oversized.diagnostics?.[0]?.code).toBe("read_output_limit");
  });
});

it.each([false, true])(
  "looks up the original receipt under the issuing Run (script=%s)",
  async (script) => {
    const calls: unknown[] = [];
    const tool = cubbyMcpExtension(
      [
        {
          name: "purchase_import_read",
          description: "Synthetic read",
          inputSchema: { type: "object" },
        },
      ],
      async (_name, args) => {
        calls.push(args);
        return { content: [] };
      },
      async () => "host",
      "current-run",
      true,
    ).tools?.[0];
    if (!tool) throw Error("Missing read");
    const api = fromPartial<ToolExecutionApi>({
      getTask: async () =>
        script ? fromPartial({ owner: "owner" }) : undefined,
      snapshot: async () =>
        fromPartial({ deadline: Date.now() + 10000, stopped: "" }),
    });
    const action = "operation_status";
    const operationId = "original-operation";
    await tool.execute(
      { action, input: { operationId } },
      api,
      BACKGROUND_CONTEXT,
    );
    await tool.execute(
      {
        action,
        input: {},
        _runExecution: { runId: "other", generation: "stale", operationId },
      },
      api,
      BACKGROUND_CONTEXT,
    );
    for (const input of [
      {},
      { operationId, _runExecution: { operationId: "other" } },
    ])
      await expect(
        tool.execute({ action, input }, api, BACKGROUND_CONTEXT),
      ).rejects.toThrow("original operationId");
    const stamped = {
      action,
      input: {},
      _runExecution: { operationId, runId: "current-run", generation: "host" },
    };
    expect(calls).toEqual([stamped, stamped]);
  },
);

describe("Mail decisions on one prepared order", () => {
  const order = {
    stableOrderId: "mail:" + "a".repeat(64),
    source: {
      kind: "mail_message",
      externalKey: "gmail:box:original",
      checksum: "a".repeat(64),
    },
    lines: ["line-1", "line-2"].map((stableLineId) => ({
      stableLineId,
      requiresProductResolution: true,
    })),
  };
  const input = {
    prepareOperationId: "prepare-1",
    resolutions: order.lines.map(({ stableLineId }) => ({
      stableLineId,
      resolution: { kind: "existing", productId: "PRD-2222" },
    })),
  };
  function peer(
    orders = [order],
    outcome = "updated",
    resultRun = "RUN-2222",
    readError = false,
    {
      refusal,
      publish,
    }: {
      refusal?: string;
      publish?: Parameters<typeof cubbyMcpExtension>[8];
    } = {},
  ) {
    const calls: unknown[] = [];
    const next = vi.fn(async () =>
      fromPartial({ isError: false, structuredOutput: { kind: "none" } }),
    );
    let messageId = "original";
    const values = new Map<string, unknown>();
    const api = fromPartial<ToolExecutionApi>({
      getTask: async () => undefined,
      executeTool: next,
      memo: vi.fn(async (name: string, ...args: unknown[]) => {
        if (args.length === 2 && !values.has(name)) values.set(name, args[0]);
        return values.get(name);
      }),
    });
    const extension = cubbyMcpExtension(
      [
        {
          name: "purchase_import",
          description: "Synthetic order",
          inputSchema: { type: "object" },
        },
      ],
      async (name, args) => {
        calls.push({ name, args });
        const { operationId } = z
          .object({ operationId: z.string() })
          .parse(args._runExecution);
        if (readError)
          return {
            content: [],
            isError: true,
            _meta: {
              "cubby/error": {
                message: "Temporary receipt failure",
                code: "SERVICE_UNAVAILABLE",
              },
            },
          };
        if (refusal && name === "purchase_import")
          return {
            content: [{ type: "text", text: "Synthetic refusal" }],
            isError: true,
            _meta: {
              "cubby/error": { message: "Synthetic refusal", reason: refusal },
            },
          };
        const runId = "RUN-2222";
        return {
          content: [],
          structuredContent:
            name === "purchase_import_read"
              ? {
                  kind: "prepare_purchase_import",
                  runId,
                  operationId,
                  state: "completed",
                  result: {
                    runId: resultRun,
                    operationId,
                    status: "running",
                    orders,
                  },
                }
              : {
                  runId,
                  operationId,
                  status: "running",
                  items: [
                    {
                      stableOrderId: order.stableOrderId,
                      outcome,
                      purchaseId: "PUR-2222",
                      findingCount: 0,
                    },
                  ],
                },
        };
      },
      async () => "current-generation",
      "current-run",
      true,
      undefined,
      undefined,
      () => ({
        mailboxId: "box",
        messageId,
        checksum: "a".repeat(64),
      }),
      publish,
    );
    const tool = extension.tools?.[0];
    if (!tool) throw Error("Missing purchase_import");
    return {
      calls,
      next,
      advance: () => {
        messageId = "following";
      },
      newTask: () => values.clear(),
      commit: (payload = input, envelope?: Record<string, string>) =>
        tool.execute(
          {
            action: "commit",
            input: payload,
            ...(envelope ? { _runExecution: envelope } : {}),
          },
          api,
          BACKGROUND_CONTEXT,
        ),
    };
  }
  it("fits delegated Mail preparation in one tool result and keeps the writer requirements", async () => {
    const binding = compiledMcpTools(
      MCP_TOOL_BINDINGS,
      MCP_TOOL_DECLARATIONS,
    ).find((tool) => tool.name === "purchase_import")!;
    const canonical = describeMcpActions(binding, ["prepare"]);
    const original = JSON.stringify(canonical);
    const tool = cubbyMcpExtension(
      purchaseAgentToolCatalog("mail_import").filter(
        (tool) => tool.name === "purchase_import",
      ),
      async () => ({
        content: [{ type: "text", text: original }],
        structuredContent: canonical,
      }),
      async () => "generation",
      "current-run",
      true,
      undefined,
      undefined,
      () => undefined,
    ).tools![0]!;
    const result = await tool.execute(
      { action: "describe", input: { actions: ["prepare"] } },
      fromPartial<ToolExecutionApi>({ getTask: async () => undefined }),
      BACKGROUND_CONTEXT,
    );
    const text = JSON.stringify(result.structuredOutput);
    expect(result.output).toEqual([{ type: "text", text }]);
    expect(JSON.stringify(canonical)).toBe(original);
    const bytes = new TextEncoder().encode(text).length;
    expect(bytes).toBeLessThan(50000);
    expect(text).not.toContain("_runExecution");
    expect(text).not.toContain("distinctFromPurchases");
    expect(text).not.toContain("primaryDocumentImageId");
    const {
      actions: [action],
    } = z
      .object({
        actions: z.tuple([
          z.object({ inputSchema: z.record(z.string(), z.json()) }),
        ]),
      })
      .parse(result.structuredOutput);
    const validate = new Ajv({ strict: false, validateFormats: true }).compile(
      action.inputSchema,
    );
    const first = {
      source: order.source,
      evidenceChecksum: order.source.checksum,
      extraction: {
        status: "needs_review",
        reason: "missing_total",
        detail: "Missing total",
        candidate: {
          orderId: null,
          orderedAt: null,
          merchant: null,
          currency: "USD",
          printedGrandTotal: null,
          lines: [],
          payments: [],
        },
      },
    };
    expect(validate({ orders: [first, first] })).toBe(true);
    // Cubby assigns every ID, so the form does not ask Pi for one.
    expect(validate({ orders: [{ ...first, lineIds: [] }] })).toBe(false);
    for (const id of ["stableOrderId", "itemOperationId", "lineIds"])
      expect(text).not.toContain(id);
    expect(
      validate({
        orders: [
          {
            ...first,
            extraction: { status: "unreadable", detail: "Missing detail page" },
          },
        ],
      }),
    ).toBe(false);
    expect(text).not.toContain("browserReviewHold");
    expect(text).not.toContain("storedValueRefunds");
    expect(text).not.toContain('"format":"date"');
    expect(
      validate({
        orders: [{ ...first, source: { ...first.source, unlisted: true } }],
      }),
    ).toBe(false);
    // Cubby supplies the source from the claim.
    const supplied = ["source", "evidenceChecksum"];
    for (const field of Object.keys(first)) {
      expect(validate({ orders: [{ ...first, [field]: undefined }] })).toBe(
        supplied.includes(field),
      );
    }
    expect(
      validate({
        orders: [
          { ...first, source: { ...first.source, kind: "vendor_export" } },
        ],
      }),
    ).toBe(false);
    expect(validate({ orders: [{ ...first, purchaser: {} }] })).toBe(false);
    expect(text).toContain("sourceReferences");
    const line = { title: "Clay pot", amount: 4, quantity: 1 };
    const quoted = (row: object) => ({
      ...first,
      extraction: {
        ...first.extraction,
        candidate: { ...first.extraction.candidate, lines: [row] },
      },
    });
    expect(
      validate({ orders: [quoted({ ...line, quote: "Clay pot $4.00" })] }),
    ).toBe(true);
    expect(validate({ orders: [quoted(line)] })).toBe(false);
  });

  it("assigns order and line IDs that replay with the call and change with a new operation", async () => {
    const sent = async (
      orders: object[],
      operationId?: string,
      mail = true,
    ) => {
      const invoke = vi.fn(async (_name: string, _args: unknown) => ({
        content: [],
        structuredContent: {},
      }));
      const tool = cubbyMcpExtension(
        [
          {
            name: "purchase_import",
            description: "Synthetic order",
            inputSchema: { type: "object" },
          },
        ],
        invoke,
        async () => "generation",
        "current-run",
        true,
        undefined,
        undefined,
        mail ? () => undefined : undefined,
      ).tools![0]!;
      await tool.execute(
        z.record(z.string(), z.json()).parse({
          action: "prepare",
          input: { orders },
          ...(operationId && { _runExecution: { operationId } }),
        }),
        fromPartial<ToolExecutionApi>({ getTask: async () => undefined }),
        BACKGROUND_CONTEXT,
      );
      return z
        .object({
          input: z.object({ orders: z.array(z.record(z.string(), z.json())) }),
        })
        .parse(invoke.mock.calls[0]?.[1]).input.orders;
    };
    const pot = { title: "Clay pot", amount: 4 };
    const two = { extraction: { candidate: { lines: [pot, pot] } } };
    const orders = [two, { extraction: { status: "unreadable" } }];
    const first = await sent(orders);
    expect(first).toEqual([
      {
        ...two,
        stableOrderId: expect.stringMatching(/^mail:[a-f0-9]{64}:1$/),
        itemOperationId: first[0]?.stableOrderId,
        extractionRevision: "mail-extraction@2",
        lineIds: ["line-1", "line-2"],
      },
      {
        ...orders[1],
        stableOrderId: expect.stringMatching(/^mail:[a-f0-9]{64}:2$/),
        itemOperationId: first[1]?.stableOrderId,
        extractionRevision: "mail-extraction@2",
        lineIds: [],
      },
    ]);
    expect(await sent(orders)).toEqual(first);
    // A stale preparation is made again under another operation ID.
    const again = await sent(orders, "again:prepare-1");
    expect(again.map((row) => row.lineIds)).toEqual(
      first.map((row) => row.lineIds),
    );
    expect(again[0]?.stableOrderId).not.toBe(first[0]?.stableOrderId);
    expect(await sent(orders, undefined, false)).toEqual(orders);
  });

  it("sends inline quotes to the preparation writer in the stored form", async () => {
    const prepare = async (candidates: object[], mail = true) => {
      const invoke = vi.fn(async (_name: string, _args: unknown) => ({
        content: [],
        structuredContent: {},
      }));
      const tool = cubbyMcpExtension(
        [
          {
            name: "purchase_import",
            description: "Synthetic order",
            inputSchema: { type: "object" },
          },
        ],
        invoke,
        async () => "generation",
        "current-run",
        true,
        undefined,
        undefined,
        mail ? () => undefined : undefined,
      ).tools![0]!;
      await tool.execute(
        {
          action: "prepare",
          input: {
            orders: candidates.map((candidate) => ({
              extraction: { status: "ready", candidate },
            })),
          },
        },
        fromPartial<ToolExecutionApi>({ getTask: async () => undefined }),
        BACKGROUND_CONTEXT,
      );
      const args = z
        .object({
          input: z.object({
            orders: z.array(
              z.object({ extraction: z.object({ candidate: z.unknown() }) }),
            ),
          }),
          _runExecution: z.object({ operationId: z.string() }),
        })
        .parse(invoke.mock.calls[0]?.[1]);
      return {
        candidates: args.input.orders.map((row) => row.extraction.candidate),
        operationId: args._runExecution.operationId,
      };
    };
    const refs = { orderId: "Order 7", orderedAt: null };
    const pot = { title: "Clay pot", amount: 4 };
    const card = { method: "card", amount: 4 };
    const stored = {
      sourceReferences: {
        ...refs,
        lines: ["Clay pot $4.00"],
        payments: ["Card $4.00"],
      },
      lines: [pot],
      payments: [card],
    };
    const inline = {
      sourceReferences: refs,
      lines: [{ ...pot, quote: "Clay pot $4.00" }],
      payments: [{ ...card, quote: "Card $4.00" }],
    };
    const unpaid = { ...inline, payments: [] };
    const sent = await prepare([inline, unpaid]);
    expect(sent.candidates).toEqual([
      stored,
      {
        ...stored,
        sourceReferences: { ...stored.sourceReferences, payments: [] },
        payments: [],
      },
    ]);
    // Both spellings are one request, so a retry replays its receipt.
    expect((await prepare([inline])).operationId).toBe(
      (await prepare([stored])).operationId,
    );
    const repeated = {
      ...inline,
      sourceReferences: stored.sourceReferences,
    };
    expect((await prepare([repeated])).candidates).toEqual([stored]);

    // A conflict or a missing quote stays as sent for the writer to refuse.
    const conflicting = {
      ...inline,
      sourceReferences: { ...stored.sourceReferences, lines: ["Fern $9.00"] },
    };
    const partial = { ...unpaid, lines: [...inline.lines, pot] };
    expect((await prepare([conflicting])).candidates).toEqual([conflicting]);
    expect((await prepare([partial])).candidates).toEqual([partial]);
    expect((await prepare([inline], false)).candidates).toEqual([inline]);
  });

  it("describes the same single-order decisions that the Mail host binds", async () => {
    const other = {
      action: "mail_resolve",
      description: "Resolve",
      inputSchema: {},
    };
    const outputSchema = { type: "object" };
    const canonical = {
      actions: [
        other,
        {
          action: "commit",
          description: "Use the public Run",
          inputSchema: { required: ["_runExecution", "stableOrderId"] },
          outputSchema,
        },
      ],
    };
    const describe = async (mail: boolean) => {
      const extension = cubbyMcpExtension(
        [
          {
            name: "purchase_import",
            description: "Synthetic order",
            inputSchema: { type: "object" },
          },
        ],
        async () => ({
          content: [{ type: "text", text: JSON.stringify(canonical) }],
          structuredContent: canonical,
        }),
        async () => "generation",
        "current-run",
        true,
        undefined,
        undefined,
        mail ? () => undefined : undefined,
      );
      const tool = extension.tools?.[0];
      if (!tool) throw Error("Missing purchase_import");
      return tool.execute(
        {
          action: "describe",
          input: {
            actions: ["mail_resolve", "commit"],
            includeOutputSchema: true,
          },
        },
        fromPartial<ToolExecutionApi>({ getTask: async () => undefined }),
        BACKGROUND_CONTEXT,
      );
    };
    expect((await describe(false)).structuredOutput).toEqual(canonical);
    const result = await describe(true);
    expect(result.structuredOutput).toMatchObject({
      actions: [
        other,
        {
          action: "commit",
          outputSchema,
          inputSchema: {
            required: ["prepareOperationId", "resolutions"],
            properties: {
              resolutions: {
                items: {
                  properties: { stableOrderId: { type: "string" } },
                  required: ["stableLineId", "resolution"],
                },
              },
            },
          },
        },
      ],
    });
    const text = JSON.stringify(result.structuredOutput);
    expect(result.output).toEqual([{ type: "text", text }]);
    expect(text).not.toContain("_runExecution");
    expect(text).not.toContain("defaultProjectId");
    expect(text).not.toContain('"distinctFrom":');
    expect(text).toContain("stableLineId");
    expect(text).toContain("productId");
    expect(text).toContain("multiple orders");
  });

  it("uses one immutable receipt for both lines and keeps the commit id stable on retry", async () => {
    const { calls, next, commit } = peer();
    expect((await commit()).control).toMatchObject({ terminate: true });
    expect(calls[0]).toMatchObject({
      name: "purchase_import_read",
      args: {
        action: "operation_status",
        _runExecution: {
          operationId: "prepare-1",
          runId: "current-run",
          generation: "current-generation",
        },
      },
    });
    expect(calls[1]).toMatchObject({
      name: "purchase_import",
      args: {
        action: "commit",
        input: {
          ...input,
          resolutions: input.resolutions.map((r) => ({
            ...r,
            stableOrderId: order.stableOrderId,
          })),
        },
        _runExecution: {
          operationId: expect.stringMatching(/^mcp:/),
          generation: "current-generation",
        },
      },
    });
    expect(next).toHaveBeenCalledOnce();
    await commit({
      resolutions: input.resolutions,
      prepareOperationId: input.prepareOperationId,
    });
    expect(calls).toHaveLength(2);
    await commit(input, { operationId: input.prepareOperationId });
    expect(calls).toHaveLength(2);
    await commit(input, { operationId: "distinct-commit" });
    expect(calls[3]).toMatchObject({
      args: { _runExecution: { operationId: "distinct-commit" } },
    });
  });
  it("resumes the same task after the nested claim moved to a new Email", async () => {
    const { commit, calls, next, advance, newTask } = peer();
    next.mockImplementationOnce(async () => {
      advance();
      throw Error("lost handoff");
    });
    await expect(commit()).rejects.toThrow("lost handoff");
    expect((await commit()).control).toMatchObject({ terminate: true });
    expect(calls).toHaveLength(2);
    expect(next.mock.calls[1]).toEqual(next.mock.calls[0]);
    newTask();
    await expect(commit()).rejects.toThrow("current Email");
    expect(calls).toHaveLength(3);
  });
  it("holds another Email and a stale checksum before the writer", async () => {
    for (const patch of [
      { externalKey: "gmail:box:other" },
      { checksum: "b".repeat(64) },
    ]) {
      const { commit, calls, next } = peer([
        { ...order, source: { ...order.source, ...patch } },
      ]);
      await expect(commit()).rejects.toThrow("current Email");
      expect(calls).toHaveLength(1);
      expect(next).not.toHaveBeenCalled();
    }
  });
  it("preserves retry diagnostics without writing or advancing", async () => {
    const { commit, calls, next } = peer([order], "updated", "RUN-2222", true);
    expect(await commit()).toMatchObject({
      isError: true,
      diagnostics: [{ code: "cubby:SERVICE_UNAVAILABLE" }],
    });
    expect(calls).toHaveLength(1);
    expect(next).not.toHaveBeenCalled();
  });
  it("refuses an inconsistent receipt before committing", async () => {
    const { calls, next, commit } = peer([order], "updated", "RUN-3333");
    await expect(commit()).rejects.toThrow("current Run");
    expect(calls).toHaveLength(1);
    expect(next).not.toHaveBeenCalled();
  });
  it("holds a conflict without advancing the Email", async () => {
    const { next, commit } = peer([order], "conflict");
    await commit();
    expect(next).not.toHaveBeenCalled();
  });
  it("leaves explicit and partially keyed requests to the canonical writer", async () => {
    for (const count of [1, 2]) {
      const { commit, calls, next } = peer();
      const payload = {
        ...input,
        resolutions: input.resolutions.map((row, i) =>
          i < count ? { ...row, stableOrderId: order.stableOrderId } : row,
        ),
      };
      await commit(payload);
      expect(calls).toHaveLength(1);
      expect(calls[0]).toMatchObject({
        name: "purchase_import",
        args: { input: payload },
      });
      expect(next).not.toHaveBeenCalled();
    }
  });
  it("refuses multiple orders, missing lines and duplicate lines before the writer", async () => {
    for (const [orders, resolutions] of [
      [[order, order], input.resolutions],
      [[order], input.resolutions.slice(0, 1)],
      [[order], [input.resolutions[0]!, input.resolutions[0]!]],
    ] as const) {
      const { calls, next, commit } = peer([...orders]);
      await expect(
        commit({ ...input, resolutions: [...resolutions] }),
      ).rejects.toThrow("prepared");
      expect(calls).toHaveLength(1);
      expect(next).not.toHaveBeenCalled();
    }
  });
  it("commits one order without decisions and claims the next Email", async () => {
    const lines = order.lines.map((line) => ({
      ...line,
      requiresProductResolution: false,
    }));
    const { calls, next, commit } = peer([{ ...order, lines }]);
    const empty = { ...input, resolutions: [] };
    expect((await commit(empty)).control).toMatchObject({ terminate: true });
    expect(calls[1]).toMatchObject({
      name: "purchase_import",
      args: { action: "commit", input: empty },
    });
    expect(next).toHaveBeenCalledOnce();
    const undecided = peer();
    await expect(undecided.commit(empty)).rejects.toThrow("prepared");
    expect(undecided.calls).toHaveLength(1);
  });
  it("sends several orders without decisions to the canonical writer", async () => {
    const { calls, next, commit } = peer([order, order]);
    const empty = { ...input, resolutions: [] };
    await commit(empty);
    expect(calls).toHaveLength(2);
    expect(calls[1]).toMatchObject({
      name: "purchase_import",
      args: { action: "commit", input: empty },
    });
    expect(next).not.toHaveBeenCalled();
  });
  it("fences each commit by the arguments the model can replay", async () => {
    const fenced: unknown[] = [];
    const publish: NonNullable<
      Parameters<typeof cubbyMcpExtension>[8]
    > = async (commit, write) => {
      fenced.push(commit);
      return write();
    };
    const options = { publish };
    const bound = peer([order], "updated", "RUN-2222", false, options);
    await bound.commit();
    const explicit = {
      ...input,
      resolutions: input.resolutions.map((row) => ({
        ...row,
        stableOrderId: order.stableOrderId,
      })),
    };
    await bound.commit(explicit);
    expect(fenced).toMatchObject([
      { input, _runExecution: { generation: "current-generation" } },
      { input: explicit, _runExecution: { generation: "current-generation" } },
    ]);
    // A receipt that cannot be read never reached the writer.
    const unread = peer([order], "updated", "RUN-2222", true, options);
    await unread.commit();
    expect(fenced).toHaveLength(2);
    // A fence that refuses keeps the writer and the next claim untouched.
    const held = peer([order], "updated", "RUN-2222", false, {
      publish: async () => {
        throw Error("Synthetic unknown outcome");
      },
    });
    await expect(held.commit()).rejects.toThrow("Synthetic unknown outcome");
    expect(held.calls).toHaveLength(1);
    expect(held.next).not.toHaveBeenCalled();
  });
  it("tells the model how to prepare again after a stale commit", async () => {
    const run = async (refusal: string) => {
      const { commit, next } = peer([order], "updated", "RUN-2222", false, {
        refusal,
      });
      const result = await commit();
      expect(result.isError).toBe(true);
      expect(next).not.toHaveBeenCalled();
      return JSON.stringify(result.output);
    };
    const stale = await run("PURCHASE_IMPORT_PREPARATION_STALE");
    expect(stale).toContain("again:prepare-1");
    expect(await run("CONSTRAINT_VIOLATION")).not.toContain("again:");
  });
});

describe("stampGeneration", () => {
  it("keeps runId when the model also names its Run's public code", async () => {
    // A coordinator wrote both, and the envelope refused the call at input
    // validation, so purchase_import.prepare never ran.
    const stamped = await stampGeneration(
      {
        _runExecution: {
          runId: "00000000-0000-4000-8000-000000000001",
          run: "RUN-SYNTH",
          operationId: "synthetic-operation",
          generation: "model-claimed",
        },
      },
      async () => "host-generation",
      "00000000-0000-4000-8000-000000000002",
    );
    expect(stamped._runExecution).toEqual({
      runId: "00000000-0000-4000-8000-000000000002",
      operationId: "synthetic-operation",
      generation: "host-generation",
    });
    // Mail can omit host-known identity. Source and replay arguments must
    // survive stamping unchanged, including after a different claim.
    const args = {
      action: "mail_resolve",
      input: {
        mailboxId: "synthetic-mailbox",
        messageId: "original-email",
        checksum: "c".repeat(64),
      },
      _runExecution: { operationId: "original-operation" },
    };
    const bound = await stampGeneration(
      args,
      async () => "host-generation",
      "00000000-0000-4000-8000-000000000002",
    );
    expect(bound.input).toEqual(args.input);
    expect(bound._runExecution).toEqual({
      operationId: "original-operation",
      runId: "00000000-0000-4000-8000-000000000002",
      generation: "host-generation",
    });
    expect(
      await stampGeneration(
        args,
        async () => "host-generation",
        "00000000-0000-4000-8000-000000000002",
      ),
    ).toEqual(bound);
    const nested = {
      action: args.action,
      input: { ...args.input, _runExecution: args._runExecution },
    };
    expect(
      await stampGeneration(
        nested,
        async () => "host-generation",
        "00000000-0000-4000-8000-000000000002",
      ),
    ).toEqual(bound);
    expect(nested.input._runExecution).toEqual(args._runExecution);
  });

  it("takes prepare item identities only from orders in delegated runs", async () => {
    const args = {
      action: "prepare",
      input: {
        orders: [{ itemOperationId: "item-a" }, { itemOperationId: "item-b" }],
      },
      _runExecution: { operationId: "root", itemOperationIds: ["other"] },
    };
    const stamped = await stampGeneration(args, async () => "host", "run");
    expect(stamped).toEqual({
      ...args,
      _runExecution: { operationId: "root", runId: "run", generation: "host" },
    });
    for (const distinctFromPurchases of [[], ["synthetic"]]) {
      const input = { ...args.input, distinctFromPurchases };
      const normalized = await stampGeneration(
        { ...args, input },
        async () => "host",
        "run",
      );
      expect(normalized.input).toEqual(
        distinctFromPurchases.length ? input : args.input,
      );
    }
    expect(await stampGeneration(args, async () => undefined)).toEqual(args);
    expect(args._runExecution.itemOperationIds).toEqual(["other"]);
  });

  it("leaves a member's public run code alone", async () => {
    const stamped = await stampGeneration(
      {
        _runExecution: { run: "RUN-SYNTH", operationId: "synthetic-operation" },
      },
      async () => undefined,
    );
    expect(stamped._runExecution).toEqual({
      run: "RUN-SYNTH",
      operationId: "synthetic-operation",
    });
  });
});

describe("Email work-item memory", () => {
  it("keeps ordered repair photos out of durable and script results", () => {
    const stagedPhotos = ["IMG-AAAAA", "IMG-BBBBB"].map(
      (attachmentId, index) => ({
        attachmentId,
        filename: attachmentId + ".png",
        mimeType: "image/png",
        checksum: (index ? "a" : "b").repeat(64),
        dataBase64: (index ? "QUJD" : "REVG").repeat(500),
      }),
    );
    const raw = { content: [], structuredContent: { stagedPhotos } };
    const images = new AttachmentImages();
    const result = cubbyToolResult(raw, true, images);
    const script = cubbyToolResult(raw, true, false);
    for (const photo of stagedPhotos) {
      expect(JSON.stringify([result, script])).not.toContain(photo.dataBase64);
      expect(JSON.stringify(script)).toContain(photo.checksum);
    }
    const [message] = hydrateAttachmentImages(
      [
        {
          role: "toolResult",
          toolCallId: "call",
          toolName: "mcp__cubby__run_read",
          isError: false,
          timestamp: 0,
          content: result.output ?? [],
        },
      ],
      images,
    );
    expect(message?.role === "toolResult" && message.content.slice(1)).toEqual(
      stagedPhotos.map((photo) => ({
        type: "image",
        mimeType: photo.mimeType,
        data: photo.dataBase64,
      })),
    );
  });

  it("holds attachment media in memory and keeps only a placeholder durable", () => {
    const dataBase64 = "QUJD".repeat(50_000);
    const read = {
      originalAttachment: {
        attachmentId: "synthetic-attachment",
        filename: "synthetic-receipt.png",
        mimeType: "image/png",
        checksum: "d".repeat(64),
        dataBase64,
      },
    };
    const images = new AttachmentImages();
    const result = cubbyToolResult(
      { content: [], structuredContent: read },
      false,
      images,
    );
    expect(JSON.stringify(result)).not.toContain(dataBase64);
    const script = JSON.stringify(
      cubbyToolResult({ content: [], structuredContent: read }, true, false),
    );
    expect(script).toContain(read.originalAttachment.checksum);
    expect(script).not.toContain(dataBase64);
    expect(images.size).toBe(1);
    const [hydrated] = hydrateAttachmentImages(
      [
        {
          role: "toolResult",
          toolCallId: "call-1",
          toolName: "mcp__cubby__purchase_import_read",
          isError: false,
          timestamp: 0,
          content: result.output ?? [],
        },
      ],
      images,
    );
    expect(hydrated?.role === "toolResult" && hydrated.content[1]).toEqual({
      type: "image",
      data: dataBase64,
      mimeType: "image/png",
    });
  });

  it.each([
    [{ kind: "none" }, true],
    [{ kind: "none", remaining: 1 }, false],
    [{ kind: "retry" }, false],
    [null, false],
  ] as const)(
    "only ends a resolved batch on an exact empty claim %j",
    async (next, terminal) => {
      const extension = cubbyMcpExtension(
        [
          {
            name: "purchase_import",
            description: "Synthetic purchase import",
            inputSchema: { type: "object" },
          },
        ],
        async () => ({
          content: [{ type: "text", text: '{"disposition":"unresolved"}' }],
        }),
        async () => "synthetic-generation",
        "00000000-0000-4000-8000-000000000001",
      );
      const resolve = extension.tools?.[0];
      if (!resolve) throw new Error("Missing synthetic purchase_import tool");
      const result = await resolve.execute(
        {
          action: "mail_resolve",
          input: { mailboxId: "synthetic-mailbox", messageId: "synthetic-old" },
        },
        fromPartial<ToolExecutionApi>({
          getTask: async () => undefined,
          executeTool: async () =>
            fromPartial({ isError: false, structuredOutput: next }),
        }),
        BACKGROUND_CONTEXT,
      );
      expect(result.control?.terminate === true).toBe(terminal);
    },
  );
  it("hands a resolved Email's Run off to the next claimed Email", async () => {
    const next = {
      kind: "email",
      email: {
        mailboxId: "synthetic-mailbox",
        messageId: "synthetic-next",
        subject: "Synthetic next order",
      },
      read: { content: { bodyText: "Synthetic next body" } },
    };
    const extension = cubbyMcpExtension(
      [
        {
          name: "purchase_import",
          description: "Synthetic purchase import",
          inputSchema: { type: "object" },
        },
      ],
      async () => ({
        content: [{ type: "text", text: '{"disposition":"unresolved"}' }],
      }),
      async () => "synthetic-generation",
      "00000000-0000-4000-8000-000000000001",
    );
    const resolve = extension.tools?.[0];
    if (!resolve) throw new Error("Missing synthetic purchase_import tool");
    const result = await resolve.execute(
      {
        action: "mail_resolve",
        input: { mailboxId: "synthetic-mailbox", messageId: "synthetic-old" },
      },
      fromPartial<ToolExecutionApi>({
        getTask: async () => undefined,
        executeTool: async () =>
          fromPartial({ isError: false, structuredOutput: next }),
      }),
      BACKGROUND_CONTEXT,
    );
    const handoff = result.control?.handoff;
    expect(handoff && handoffWork(handoff)).toEqual(next);
    const continuation = result.output?.at(-1);
    expect(
      continuation?.type === "text" && JSON.parse(continuation.text),
    ).toEqual({
      kind: "resolve_result",
      nextWork: {
        kind: "email",
        handoff: true,
        email: {
          mailboxId: "synthetic-mailbox",
          messageId: "synthetic-next",
          subject: "Synthetic next order",
        },
      },
    });
    expect(JSON.stringify(result.output)).not.toContain("Synthetic next body");
  });
});

it("drops only a refused scan continuation on direct inspection", async () => {
  const revision = "a".repeat(64);
  const selection = { accountRevision: revision, afterPurchase: "PUR-2ABC" };
  const doc = {
    accountScan: {
      revision,
      afterPurchase: selection.afterPurchase,
      loaded: 25,
      total: 50,
      evidence: null,
    },
  };
  const api = fromPartial<ToolExecutionApi>({
    commit: vi.fn(async (write: (tx: unknown) => Promise<unknown>) =>
      write({ doc: async () => doc }),
    ),
  });
  const read = (code: string) =>
    loadPurchaseRepairMcpContext(
      async () => ({
        content: [],
        isError: true,
        _meta: { "cubby/error": { code, message: "Refused" } },
      }),
      "synthetic-run",
      async () => "generation",
      undefined,
      selection,
      { api, context: BACKGROUND_CONTEXT },
    );
  await expect(read("SERVICE_UNAVAILABLE")).rejects.toThrow("Refused");
  expect(doc.accountScan.loaded).toBe(25);
  await expect(read("RUN_CONTROL_REFUSED")).rejects.toThrow("Refused");
  expect(doc.accountScan.loaded).toBe(25);
  await expect(read("REPAIR_ACCOUNT_CHANGED")).rejects.toThrow("Refused");
  expect(doc.accountScan).toBeUndefined();
});

it("keeps the current Run and generation when inspecting the next evidence page", async () => {
  const calls: unknown[] = [];
  const selection = {
    orderNumbers: ["SYN-123", "SYN-456"],
    afterPurchase: "PUR-2ABC",
    evidenceCursor: { revision: "a".repeat(64), offset: 12 },
  };
  const tool = browserRepairExtension({
    services: () => {
      throw Error("No browser needed");
    },
    generationFor: async () => "synthetic-generation",
    loadContext: async (_api, _context, page) =>
      loadPurchaseRepairMcpContext(
        async (name, args) => {
          calls.push({ name, args });
          return {
            content: [],
            structuredContent: {
              targetKind: "product",
              mode: "investigate",
              product: null,
              purchase: null,
              vendorAccount: null,
              allowedOrigins: [],
              initialUrl: null,
              hasConnectedBrowser: false,
            },
          };
        },
        "synthetic-run",
        async () => "synthetic-generation",
        undefined,
        page,
      ),
  }).tools?.find((tool) => tool.name === "inspect_target_purchase");
  if (!tool) throw Error("Missing inspection tool");
  const api = fromPartial<ToolExecutionApi>({
    commit: vi.fn(),
    details: vi.fn(),
  });
  expect(tool.outputLimits?.maxBytes).toBe(192 * 1024);
  await expect(
    tool.execute({ ...selection, runId: "foreign" }, api, BACKGROUND_CONTEXT),
  ).rejects.toThrow(/runId/);
  await expect(
    tool.execute({ includeInitialPage: true }, api, BACKGROUND_CONTEXT),
  ).rejects.toThrow(/includeInitialPage/);
  await tool.execute(selection, api, BACKGROUND_CONTEXT);
  expect(calls).toMatchObject([
    {
      name: "run_read",
      args: {
        action: "repair_context",
        input: selection,
        _runExecution: {
          generation: "synthetic-generation",
          runId: "synthetic-run",
        },
      },
    },
  ]);
});

it("gives a Run nobody started no tool to ask a member", () => {
  const names = (unattended: boolean) =>
    browserRepairExtension({
      unattended,
      services: () => {
        throw Error("No browser needed");
      },
      generationFor: async () => "synthetic-generation",
      loadContext: vi.fn(),
    }).tools?.map((tool) => tool.name) ?? [];
  const withheld = ["ask_member"];
  expect(names(false)).toEqual(expect.arrayContaining(withheld));
  expect(names(true)).toEqual(
    names(false).filter((name) => !withheld.includes(name)),
  );
});

it("gives a Run on a saved page no tool to open a page or ask", () => {
  const tools = browserRepairExtension({
    savedPage: true,
    services: () => {
      throw Error("No browser needed");
    },
    generationFor: async () => "synthetic-generation",
    loadContext: vi.fn(),
  }).tools?.map((tool) => tool.name);
  expect(tools).toEqual(["inspect_target_purchase", "propose_purchase_repair"]);
});

it("avoids a missing URL wait when either account date bounds new starts", async () => {
  const memo = vi.fn().mockRejectedValue(new Error("Reached handoff"));
  const api = fromPartial<ToolExecutionApi>({ memo });
  const ask = (bounds: { from?: string; to?: string }) => {
    const tool = browserRepairExtension({
      services: () => {
        throw Error("No browser needed");
      },
      generationFor: async () => "synthetic-generation",
      loadContext: async () =>
        fromPartial({
          targetKind: "vendor_account",
          reconciliation: { mode: "fill_gaps", ...bounds },
        }),
    }).tools?.find((t) => t.name === "ask_member");
    if (!tool) throw Error("Missing member tool");
    return tool.execute(
      { kind: "missing_url", prompt: "Supply the order page" },
      api,
      BACKGROUND_CONTEXT,
    );
  };
  for (const bounds of [{ from: "2026-01-01" }, { to: "2026-02-01" }]) {
    expect(await ask(bounds)).toMatchObject({ isError: true });
  }
  expect(memo).not.toHaveBeenCalled();
  await expect(ask({})).rejects.toThrow("Reached handoff");
});

it("waits for a sign-in only when the Run does not search for its order", async () => {
  const memo = vi.fn().mockRejectedValue(new Error("Reached handoff"));
  const ask = (run: object) =>
    browserRepairExtension({
      services: () => {
        throw Error("No browser needed");
      },
      generationFor: async () => "synthetic-generation",
      loadContext: async () =>
        fromPartial({
          mode: "repair",
          initialUrl: null,
          purchase: { orderUrl: null },
          ...run,
        }),
    })
      .tools!.find((t) => t.name === "ask_member")!
      .execute(
        { kind: "sign_in", prompt: "Sign in" },
        fromPartial<ToolExecutionApi>({ memo }),
        BACKGROUND_CONTEXT,
      );
  expect(await ask({})).toMatchObject({ isError: true });
  expect(memo).not.toHaveBeenCalled();
  const page = "https://shop.example/orders/1";
  for (const run of [
    { mode: "investigate" },
    { initialUrl: page },
    { purchase: { orderUrl: page } },
    { purchase: null, vendorAccount: {} },
  ])
    await expect(ask(run)).rejects.toThrow("Reached handoff");
});

it("rechecks a later saved listing before offering a member handoff", async () => {
  const sourcePage = {
    evidenceCursor: { revision: "a".repeat(64), offset: 13 },
  };
  const openUrl = "https://shop.example/item/abc";
  const stalePage = {
    evidenceCursor: { revision: "b".repeat(64), offset: 14 },
  };
  const reads: unknown[] = [];
  const tool = browserRepairExtension({
    services: () => {
      throw Error("No browser needed");
    },
    generationFor: async () => "synthetic-generation",
    loadContext: async (_api, _context, page) => {
      reads.push(page);
      if (page?.evidenceCursor?.offset === 14)
        throw new Error("Stale selection");
      return {
        targetKind: "product",
        mode: "investigate",
        purchase: null,
        vendorAccount: null,
        product: {
          shortcode: "PRD-1234",
          name: "Kettle",
          notes: null,
          brand: null,
          hasImage: false,
          listingUrls: page?.evidenceCursor?.offset === 13 ? [openUrl] : [],
          externalIds: [],
        },
        allowedOrigins: [],
        initialUrl: null,
        hasConnectedBrowser: false,
      };
    },
  }).tools?.find((t) => t.name === "ask_member");
  if (!tool) throw Error("Missing member tool");
  const memo = vi.fn().mockRejectedValue(new Error("Reached verified handoff"));
  const snapshot = vi.fn();
  const api = fromPartial<ToolExecutionApi>({ snapshot, memo });
  const args = { kind: "sign_in", prompt: "Sign in", openUrl };
  await tool.execute(args, api, BACKGROUND_CONTEXT);
  await tool.execute(
    { ...args, sourcePage, openUrl: openUrl + "/other" },
    api,
    BACKGROUND_CONTEXT,
  );
  expect(memo).not.toHaveBeenCalled();
  await expect(
    tool.execute({ ...args, sourcePage }, api, BACKGROUND_CONTEXT),
  ).rejects.toThrow("Reached verified handoff");
  const observed = (generation: string) =>
    snapshot.mockResolvedValue({
      pages: { p1: { generation, url: openUrl, links: {} } },
    });
  observed("old-generation");
  await expect(
    tool.execute({ ...args, sourcePage: stalePage }, api, BACKGROUND_CONTEXT),
  ).rejects.toThrow("Stale selection");
  observed("synthetic-generation");
  await expect(
    tool.execute({ ...args, sourcePage: stalePage }, api, BACKGROUND_CONTEXT),
  ).rejects.toThrow("Reached verified handoff");
  expect(reads.at(-1)).toBeUndefined();
});

it("parks on the shared browser command and its original deadline", async () => {
  const commandId = crypto.randomUUID();
  const url = "https://shop.example/lamp";
  const expiresAt = new Date(Date.now() + 30_000);
  const enqueueBrowserCommand = vi.fn().mockResolvedValue({
    status: "queued",
    commandId,
    url,
    expiresAt: expiresAt.toISOString(),
  });
  const tool = browserRepairExtension({
    services: () => fromPartial({ enqueueBrowserCommand }),
    generationFor: async () => "synthetic-generation",
    loadContext: vi.fn(),
  }).tools?.find((t) => t.name === "browser_read");
  if (!tool) throw Error("Missing browser tool");
  const api = fromPartial<ToolExecutionApi>({
    taskId: "joined-read",
    snapshot: vi.fn(async () => undefined),
    memo: vi.fn(async (name: string) =>
      name === "browser-command-id"
        ? { commandId: crypto.randomUUID() }
        : undefined,
    ),
    commit: vi.fn(async (write: (tx: unknown) => Promise<unknown>) =>
      write({ doc: async () => ({}) }),
    ),
    details: vi.fn(),
    now: () => Date.now(),
  });
  const result = await tool.execute(
    { url, reason: "Inspect lamp" },
    api,
    BACKGROUND_CONTEXT,
  );
  expect(result).toMatchObject({
    kind: "sleep",
    checkpoint: { commandId },
    until: expiresAt.getTime(),
  });
  expect(result).toMatchObject({
    signals: [BrowserCommandSignal.key(commandId)],
  });
  expect(api.details).toHaveBeenCalledWith(
    expect.objectContaining({ commandId }),
    BACKGROUND_CONTEXT,
  );
});

it("replays a cached browser read from its authorized receipt without a second visit", async () => {
  const url = "https://shop.example/lamp";
  const observation = {
    url,
    finalUrl: url,
    origin: new URL(url).origin,
    title: "Lamp",
    kind: "product",
    headings: [],
    text: "Lamp",
    images: [],
    links: [],
    tables: [],
    identifiers: {},
    challenge: { detected: false },
    truncated: true,
    observedAt: new Date().toISOString(),
  };
  const commandId = crypto.randomUUID();
  const enqueueBrowserCommand = vi
    .fn()
    .mockResolvedValue({ status: "already_completed", commandId, observation });
  const readBrowserCommand = vi
    .fn()
    .mockResolvedValue({ status: "completed", commandId, observation });
  const tool = browserRepairExtension({
    services: () => fromPartial({ enqueueBrowserCommand, readBrowserCommand }),
    generationFor: async () => "synthetic-generation",
    loadContext: vi.fn(),
  }).tools?.find((t) => t.name === "browser_read");
  if (!tool) throw Error("Missing browser tool");
  const doc = { pageOrder: [], pages: {}, observationsUsed: 0 };
  const values = new Map<string, unknown>();
  const api = fromPartial<ToolExecutionApi>({
    memo: vi.fn(async (name: string, ...args: unknown[]) => {
      if (args.length === 2 && !values.has(name)) values.set(name, args[0]);
      return values.get(name);
    }),
    commit: vi.fn(async (write: (tx: unknown) => Promise<unknown>) =>
      write({ doc: async () => doc }),
    ),
    taskId: "read-lamp",
    snapshot: vi.fn(async () => doc),
  });
  const execute = () =>
    tool.execute({ url, reason: "Inspect lamp" }, api, BACKGROUND_CONTEXT);
  const first = await execute();
  expect(await execute()).toEqual(first);
  expect(doc).toMatchObject({ pageOrder: ["p1"], observationsUsed: 1 });
  expect(readBrowserCommand).toHaveBeenCalledWith({ commandId });
  readBrowserCommand.mockResolvedValueOnce({
    status: "cancelled",
    observation: null,
  });
  expect(await execute()).toMatchObject({ isError: true });
  expect(enqueueBrowserCommand).toHaveBeenCalledTimes(1);
});

async function readHistoryPreview(
  observation: { url: string } & Record<string, unknown>,
  viewOrderUrl?: string,
  compact: boolean | "auto" = true,
) {
  const { url } = observation;
  const readCommandId = crypto.randomUUID();
  const followCommandId = crypto.randomUUID();
  const enqueueBrowserCommand = vi
    .fn()
    .mockResolvedValueOnce({
      status: "already_completed",
      commandId: readCommandId,
      observation,
    })
    .mockResolvedValueOnce({
      status: "queued",
      commandId: followCommandId,
      url: viewOrderUrl,
      expiresAt: new Date(Date.now() + 30_000).toISOString(),
    });
  const tools = browserRepairExtension({
    services: () => fromPartial({ enqueueBrowserCommand }),
    generationFor: async () => "synthetic-generation",
    loadContext: vi.fn(),
  }).tools;
  const browserRead = tools?.find((t) => t.name === "browser_read");
  const browserFollow = tools?.find((t) => t.name === "browser_follow");
  if (!browserRead || !browserFollow) throw Error("Missing browser tools");

  const doc = { pageOrder: [], pages: {}, observationsUsed: 0 };
  const makeApi = (taskId: string) => {
    const values = new Map<string, unknown>();
    return fromPartial<ToolExecutionApi>({
      taskId,
      memo: vi.fn(async (name: string, ...args: unknown[]) => {
        if (args.length === 2 && !values.has(name)) values.set(name, args[0]);
        return values.get(name);
      }),
      commit: vi.fn(async (write: (tx: unknown) => Promise<unknown>) =>
        write({ doc: async () => doc }),
      ),
      snapshot: vi.fn(async () => doc),
      details: vi.fn(),
      now: () => Date.now(),
    });
  };

  const readResult = await browserRead.execute(
    {
      url,
      ...(compact !== "auto" && { compact }),
      reason: "Inspect order history",
    },
    makeApi("read-orders"),
    BACKGROUND_CONTEXT,
  );
  if (!("output" in readResult)) throw Error("Expected completed browser_read");
  const block = readResult.output?.[0];
  if (block?.type !== "text") throw Error("Expected text preview");
  if (
    compact === true &&
    new TextEncoder().encode(block.text).byteLength > 8000
  )
    throw Error("Compact history exceeded its byte budget");
  const preview = JSON.parse(block.text) as {
    visibleOrders?: Array<{ orderId: string; linkRef: string }>;
    omittedLinks?: number;
    pageRef: string;
    truncated: boolean;
    images: Array<{ ref: string; stagedMediaKey?: string | null }>;
    links: Array<{ ref: string; label: string; precedingText?: string }>;
    positions?: Array<{ ref: string; offset: number }>;
    flow?: Array<string | string[]>;
  };
  return { preview, browserFollow, enqueueBrowserCommand, makeApi };
}

function historyFixture(extra: number) {
  const url = "https://shop.example/orders";
  const viewOrderUrl = "https://shop.example/orders/syn-1001";
  const firstDetailsUrl = "https://shop.example/orders/syn-1002";
  const secondDetailsUrl = "https://shop.example/orders/syn-1003";
  const prefix = "Order SYN-1001 ";
  const viewOrderOffset = prefix.length;
  const beforeFirstDetails = `${prefix}View order\n---\nOrder SYN-1002 `;
  const firstDetailsOffset = beforeFirstDetails.length;
  const beforeSecondDetails = `${beforeFirstDetails}Details\n---\nOrder SYN-1003 `;
  const secondDetailsOffset = beforeSecondDetails.length;
  const text = `${beforeSecondDetails}Details\n${"Synthetic order row filler. ".repeat(320)}`;
  const alt = extra
    ? "Synthetic kettle ".repeat(17).trim()
    : "Synthetic kettle";
  const galleryLinks = Array.from({ length: extra ? 37 : 0 }, (_, i) => ({
    ref: "l" + (i + 4),
    kind: "product" as const,
    label: "x".repeat(121),
    href: url + "/" + i,
  }));
  const observation = {
    url,
    finalUrl: url,
    origin: new URL(url).origin,
    title: "Order history",
    kind: "order_list" as const,
    headings: ["Recent orders"],
    text,
    images: [
      {
        ref: "i1",
        src: "https://shop.example/images/syn-kettle.jpg",
        alt,
        width: 600,
        height: 600,
        stagedMediaKey: "IMG-AAAA",
      },
      {
        ref: "i2",
        src: "https://shop.example/images/syn-cup.jpg",
        alt: "Synthetic cup",
        width: 320,
        height: 240,
      },
      ...Array.from({ length: extra }, (_, i) => ({
        ref: "i" + (i + 3),
        src: "https://shop.example/gallery/" + i,
        alt: "x".repeat(300),
        width: 320,
        height: 240,
      })),
    ],
    links: [
      {
        ref: "l1",
        kind: "other" as const,
        label: "View order",
        textOffset: viewOrderOffset,
        href: viewOrderUrl,
      },
      {
        ref: "l2",
        kind: "order" as const,
        label: "Details",
        textOffset: firstDetailsOffset,
        href: firstDetailsUrl,
      },
      {
        ref: "l3",
        kind: "order" as const,
        label: "Details",
        textOffset: secondDetailsOffset,
        href: secondDetailsUrl,
      },
      ...galleryLinks,
    ],
    visibleOrders: [
      { orderId: "SYN-1001", linkRef: "l1" },
      { orderId: "SYN-1003", linkRef: "l3" },
    ],
    tables: [],
    identifiers: {},
    challenge: { detected: false },
    truncated: true,
    observedAt: new Date().toISOString(),
  };
  return { observation, viewOrderUrl, alt, galleryLinks };
}

it("keeps table rows and photo references when only the link URLs overflow", async () => {
  const { observation } = historyFixture(0);
  const tables = [
    {
      rows: [["SYN-1001", "Kettle"]],
      rowAssets: [{ row: 0, linkRefs: ["l1"], imageRef: "i1" }],
    },
  ];
  const { preview } = await readHistoryPreview({
    ...observation,
    tables,
    links: [
      ...observation.links,
      { ref: "l4", label: "Catalog", href: observation.url, kind: "other" },
    ].map((link) => ({
      ...link,
      href: link.href + "/" + "a".repeat(1950),
    })),
  });
  expect(preview).toMatchObject({ tables });
  expect(preview.links[0]).toMatchObject({ ref: "l1" });
  expect(preview.links[0]).not.toHaveProperty("href");
  expect(preview.images[0]?.ref).toBe("i1");
});

it.each([0, 38])("keeps links and staged labels (+%i)", async (extra) => {
  const { observation, viewOrderUrl, alt, galleryLinks } =
    historyFixture(extra);
  expect(
    new TextEncoder().encode(JSON.stringify(observation)).byteLength,
  ).toBeGreaterThan(8000);

  const { preview, browserFollow, enqueueBrowserCommand, makeApi } =
    await readHistoryPreview(observation, viewOrderUrl);
  expect(preview.images).toHaveLength(extra ? 1 : 2);
  expect(preview.images[0]).toHaveProperty("alt", alt);
  expect(preview.links.slice(3).map((l) => l.ref)).toEqual(
    galleryLinks.map((l) => l.ref),
  );
  expect(preview.visibleOrders).toEqual([
    { orderId: "SYN-1001", linkRef: "l1" },
    { orderId: "SYN-1003", linkRef: "l3" },
  ]);
  expect({ ...preview, links: preview.links.slice(0, 3) }).toMatchObject({
    pageRef: "p1",
    truncated: true,
    images: [
      { ref: "i1", stagedMediaKey: "IMG-AAAA", alt },
      ...(extra
        ? []
        : [{ ref: "i2", alt: "Synthetic cup", width: 320, height: 240 }]),
    ],
    links: [
      expect.objectContaining({ ref: "l1", label: "View order" }),
      expect.objectContaining({
        ref: "l2",
        label: "Details",
        precedingText: "Order SYN-1002",
      }),
      expect.objectContaining({
        ref: "l3",
        label: "Details",
        precedingText: "Order SYN-1003",
      }),
    ],
  });
  for (const image of preview.images) expect(image).not.toHaveProperty("src");
  expect(preview.links[0]).not.toHaveProperty("precedingText");

  const viewOrderLink = preview.links.find(
    (link) => link.label === "View order",
  );
  if (!viewOrderLink) throw Error("Expected View order link in preview");
  const followResult = await browserFollow.execute(
    {
      pageRef: preview.pageRef,
      linkRef: viewOrderLink.ref,
      reason: "Open order page",
    },
    makeApi("follow-order"),
    BACKGROUND_CONTEXT,
  );
  expect(followResult).toMatchObject({ kind: "sleep" });
  expect(enqueueBrowserCommand).toHaveBeenLastCalledWith(
    expect.objectContaining({
      kind: "follow",
      url: viewOrderUrl,
      generation: "synthetic-generation",
    }),
  );
});

it("keeps verified order links and unstaged photos ahead of gallery links", async () => {
  const url = "https://shop.example/orders";
  const visibleOrders = Array.from({ length: 8 }, (_, i) => ({
    orderId: "SYN-" + (2001 + i),
    linkRef: "l" + i,
  }));
  const links = visibleOrders.flatMap(({ linkRef, orderId }) => [
    ...Array.from({ length: 6 }, (_, i) => ({
      ref: linkRef + "g" + i,
      label:
        linkRef === "l4" && i === 0 ? "View invoice" : "Gallery 🧶".repeat(14),
      kind: "product" as const,
      href:
        linkRef === "l4" && i === 0
          ? url + "/invoice"
          : url + "/gallery/" + linkRef + i,
    })),
    {
      ref: linkRef,
      kind: "order" as const,
      label: "View order",
      href: url + "/" + orderId,
    },
  ]);
  const images = Array.from({ length: 16 }, (_, i) => ({
    ref: "i" + i,
    alt: "Photo i" + i,
    width: 320,
    height: 240,
    src: url + "/i" + i + ".jpg",
  }));
  const observation = {
    url,
    finalUrl: url,
    origin: new URL(url).origin,
    title: "History",
    kind: "order_list" as const,
    headings: [],
    tables: [],
    identifiers: {},
    challenge: { detected: false },
    text: "Synthetic introduction. ".repeat(60),
    truncated: false,
    links,
    images,
    visibleOrders,
    observedAt: new Date().toISOString(),
  };
  const { preview } = await readHistoryPreview(observation);
  expect(preview.visibleOrders).toEqual(visibleOrders);
  expect(preview.images).toEqual(
    images.map(({ src: _src, ...image }) => image),
  );
  expect(preview.omittedLinks).toBeGreaterThan(0);
  expect(preview.omittedLinks).toBe(links.length - preview.links.length);
  expect(preview.links.slice(0, visibleOrders.length)).toEqual(
    visibleOrders.map(({ linkRef }) => ({
      ref: linkRef,
      kind: "order",
      label: "View order",
    })),
  );
  expect(preview.links).toContainEqual(
    expect.objectContaining({ ref: "l4g0", label: "View invoice" }),
  );
  for (const link of preview.links) expect(link).not.toHaveProperty("href");
});

it.each(["too many links", "clipped order number"])(
  "falls back to whole links when page order would lose evidence (%s)",
  async (mode) => {
    const { observation } = historyFixture(0);
    const many = mode === "too many links";
    const visibleOrders = Array.from({ length: many ? 60 : 2 }, (_, i) => ({
      orderId: "SYN-" + (3000 + i),
      linkRef: "l" + i,
    }));
    const positions: Array<{ offset: number; ref: string }> = [];
    let text = "";
    const links = visibleOrders.map(({ orderId, linkRef }, i) => {
      const filler = "Note filler text. ".repeat(260);
      text += many
        ? ""
        : i
          ? filler + "\nOrder " + orderId + "\n" + filler + "\n"
          : "Order " + orderId + " ";
      const label = many
        ? orderId + " " + "cloth ".repeat(35).trim()
        : "View order";
      const textOffset = text.length;
      positions.push({ ref: linkRef, offset: textOffset });
      text += label;
      if (i === 0 || i === visibleOrders.length - 1)
        positions.push({ ref: "i1", offset: text.length });
      text += "\n";
      return {
        ref: linkRef,
        label,
        textOffset,
        kind: "order" as const,
        href: observation.url + "/" + orderId,
      };
    });
    const page = {
      ...observation,
      text,
      images: observation.images.slice(0, 1),
      links,
      positions,
      visibleOrders,
    };
    const { preview } = await readHistoryPreview(page);
    expect(preview.flow).toBeUndefined();
    expect(preview.positions).toBeUndefined();
    expect(preview.images).toMatchObject([
      { ref: "i1", stagedMediaKey: "IMG-AAAA" },
    ]);
    expect(preview.visibleOrders).toEqual(
      visibleOrders.slice(0, preview.links.length),
    );
    expect(preview.links.length).toBeGreaterThan(0);
    expect(preview.links.length < links.length).toBe(many);
    expect(preview.omittedLinks ?? 0).toBe(links.length - preview.links.length);
    expect(preview.links[0]?.precedingText).toBe(
      many ? undefined : "Order SYN-3000",
    );
    const { preview: automatic } = await readHistoryPreview(
      page,
      undefined,
      "auto",
    );
    expect(automatic.flow).toBeUndefined();
    expect(automatic.positions).toEqual(positions);
    expect(automatic.visibleOrders).toEqual(visibleOrders);
    expect(automatic.omittedLinks).toBeUndefined();
  },
);

it("preserves interleaved flow order and staged keys without URLs", async () => {
  const { observation, viewOrderUrl: order1Url } = historyFixture(0);
  const [first, second, third] = observation.links.map((link) =>
    "textOffset" in link ? link.textOffset : 0,
  );
  const positions = [
    { offset: first!, ref: "l1" },
    { offset: first! + 10, ref: "i2" },
    { offset: first! + 10, ref: "i1" },
    { offset: second!, ref: "l2" },
    { offset: third!, ref: "l3" },
    { offset: third! + 7, ref: "i1" },
  ];
  const { preview, browserFollow, enqueueBrowserCommand, makeApi } =
    await readHistoryPreview({ ...observation, positions }, order1Url);
  const read = (compact: false | "auto") =>
    readHistoryPreview({ ...observation, positions }, order1Url, compact);
  expect((await read("auto")).preview).toEqual(preview);
  const full = (await read(false)).preview;
  expect(full.flow).toBeUndefined();
  expect(full.positions).toEqual(positions);
  expect(full.links[0]).toHaveProperty("href", order1Url);
  expect(
    (await readHistoryPreview(observation, order1Url, "auto")).preview,
  ).toEqual({ ...full, positions: undefined });
  expect(preview.images).toEqual([{ ref: "i1", stagedMediaKey: "IMG-AAAA" }]);
  expect(preview.flow?.filter(Array.isArray)).toEqual([
    ["l1", "View order"],
    ["i2", "Synthetic cup"],
    ["i1", "Synthetic kettle"],
    ["l2", "Details"],
    ["l3", "l2"],
    ["i1", "i1"],
  ]);
  // A history can have rendered positions without any recognized order cards.
  const unpaired = { ...observation, positions, visibleOrders: undefined };
  for (const compact of [true, "auto"] as const) {
    const { preview: large } = await readHistoryPreview(
      unpaired,
      order1Url,
      compact,
    );
    expect(large.flow).toEqual(preview.flow);
    const { preview: short } = await readHistoryPreview(
      {
        ...unpaired,
        truncated: false,
        text: observation.text.slice(0, third! + 7),
      },
      order1Url,
      compact,
    );
    expect(short.flow?.filter(Array.isArray)).toEqual(
      preview.flow?.filter(Array.isArray),
    );
    expect(short.truncated).toBe(false);
    expect(short.visibleOrders).toBeUndefined();
    expect(short.links[0]).toHaveProperty("href", order1Url);
    const { preview: partial } = await readHistoryPreview(
      {
        ...unpaired,
        visibleOrders: observation.visibleOrders.slice(0, 1),
        text: observation.text.slice(0, third! + 7),
      },
      order1Url,
      compact,
    );
    expect(partial.flow).toEqual(short.flow);
  }
  expect(JSON.stringify(preview.flow)).not.toContain("https://");
  expect(
    await browserFollow.execute(
      {
        pageRef: preview.pageRef,
        linkRef: ["l1", "unknown"],
        reason: "Inspect both",
      },
      makeApi("bad-group"),
      BACKGROUND_CONTEXT,
    ),
  ).toMatchObject({ isError: true });
  expect(enqueueBrowserCommand).toHaveBeenCalledTimes(1);
  const followResult = await browserFollow.execute(
    { pageRef: preview.pageRef, linkRef: "l1", reason: "Open order page" },
    makeApi("follow-order-flow"),
    BACKGROUND_CONTEXT,
  );
  expect(followResult).toMatchObject({ kind: "sleep" });
  expect(enqueueBrowserCommand).toHaveBeenLastCalledWith(
    expect.objectContaining({
      kind: "follow",
      url: order1Url,
      generation: "synthetic-generation",
    }),
  );

  for (const patch of [
    { positions: [{ offset: -1, ref: "l1" }, ...positions.slice(1)] },
    {
      positions: [
        ...positions,
        { offset: observation.text.length + 1, ref: "i1" },
      ],
    },
    { positions: [...positions].reverse() },
    {
      positions: [
        ...positions,
        { offset: observation.text.length, ref: "l99" },
      ],
    },
    { positions: positions.slice(1) },
    { challenge: { detected: true } },
    { incomplete: true },
  ]) {
    for (const mode of [true, "auto", false] as const) {
      const { preview: fallback } = await readHistoryPreview(
        { ...observation, positions, ...patch },
        order1Url,
        mode,
      );
      expect(fallback.flow).toBeUndefined();
      expect(fallback.positions).toBeUndefined();
    }
  }
});

it("advances across a target Product's listings, never to those of a Purchase", async () => {
  const first = "https://shop.example/items/blue";
  const second = "https://shop.example/items/red";
  const home = "https://shop.example/";
  const listing = (url: string) => ({
    hasImage: false,
    identifiers: [{ listing: { url } }],
  });
  const loadContext = vi
    .fn()
    .mockResolvedValue({ product: { listingUrls: [first, first, second] } });
  const enqueueBrowserCommand = vi
    .fn()
    .mockResolvedValue({ status: "refused", reason: "fixture" });
  const tool = browserRepairExtension({
    services: () => fromPartial({ enqueueBrowserCommand }),
    generationFor: async () => "synthetic-generation",
    loadContext,
  }).tools?.find((t) => t.name === "browser_read");
  if (!tool) throw Error("Missing browser tool");
  const pages: Record<string, unknown> = {};
  const task = () => {
    const values = new Map<string, unknown>();
    const api = fromPartial<ToolExecutionApi>({
      snapshot: vi.fn(async () => ({ pages })),
      memo: vi.fn(async (name: string, ...args: unknown[]) => {
        if (args.length === 2 && !values.has(name)) values.set(name, args[0]);
        return values.get(name);
      }),
    });
    return () =>
      tool.execute({ reason: "Read missing cover" }, api, BACKGROUND_CONTEXT);
  };
  const replay = task();
  await replay();
  pages["p1"] = { url: first + "/detail", requestedUrl: first, kind: "page" };
  await replay();
  await task()();
  pages["p2"] = { url: second, kind: "page" };
  const exhausted = await task()();
  expect(enqueueBrowserCommand.mock.calls.map(([input]) => input.url)).toEqual([
    first,
    first,
    second,
  ]);
  expect(JSON.stringify(exhausted)).toContain("listings_visited");
  loadContext.mockResolvedValueOnce({
    purchase: { orderUrl: first, products: [listing(second)] },
  });
  await task()();
  expect(enqueueBrowserCommand).toHaveBeenLastCalledWith(
    expect.objectContaining({ url: first }),
  );

  const onlineMissingUrl = {
    orderEvidence: "online_account",
    purchase: {
      vendorWebsite: home,
      gaps: ["missing_order_url"],
      products: [listing(second)],
    },
  };
  loadContext.mockResolvedValueOnce(onlineMissingUrl);
  await task()();
  expect(enqueueBrowserCommand).toHaveBeenLastCalledWith(
    expect.objectContaining({ url: home }),
  );
  enqueueBrowserCommand.mockClear();
  loadContext.mockResolvedValueOnce({
    ...onlineMissingUrl,
    orderEvidence: "receipt_only",
  });
  expect(JSON.stringify(await task()())).toContain("missing_url");
  expect(enqueueBrowserCommand).not.toHaveBeenCalled();
});

it.each(["mail_import", "photo_inventory", "purchase_repair"] as const)(
  "discovers scoped %s reads without expanding the script catalog",
  (purpose) => {
    const extension = cubbyMcpExtension(
      purchaseAgentToolCatalog(purpose),
      vi.fn(),
      undefined,
      undefined,
      false,
      undefined,
      undefined,
      undefined,
      undefined,
      purpose === "purchase_repair",
    );
    const callable =
      extension.tools?.filter((t) => codeCatalogTool(t.name, purpose)) ?? [];
    const catalog = discoveryCatalog(
      fromPartial({ extensions: [extension], callable }),
    );
    const name = "mcp__cubby__run_read";
    const repair = purpose === "purchase_repair";
    expect(callable.find((t) => t.name === name)?.outputLimits?.maxBytes).toBe(
      repair ? 192 * 1024 : undefined,
    );
    const matches = discover(catalog, "api", [
      repair ? name : { query: "run", namespace: "cubby" },
    ]);
    expect(matches).toContain(name);
    expect(catalog.tools.map((t) => t.name)).not.toContain(
      "mcp__cubby__purchase_import",
    );
    expect(
      catalog.tools.every(
        (t) => t.namespace === (repair ? undefined : "cubby"),
      ),
    ).toBe(true);
    expect(catalog.tools.map((t) => t.name)).toEqual(
      purpose === "purchase_repair" ? [name] : callable.map((t) => t.name),
    );
    const flat = codemodeSection(
      {
        tools: catalog.tools.map((t) => ({ ...t, namespace: undefined })),
        namespaces: [],
      },
      0,
    );
    const grouped = codemodeSection(catalog, 0);
    expect(grouped).toContain(repair ? name : "cubby");
    expect(grouped?.length).toBeLessThanOrEqual(flat?.length ?? 0);
  },
);

it("tracks a Code Mode account read once without exposing private progress state", async () => {
  const revision = "a".repeat(64);
  const page = {
    targetKind: "vendor_account",
    mode: "repair",
    purchase: null,
    product: null,
    initialUrl: null,
    hasConnectedBrowser: true,
    allowedOrigins: [],
    vendorAccount: {
      shortcode: "VAC-TEST1",
      vendorName: "Synthetic",
      vendorWebsite: null,
      accountRevision: revision,
      totalPurchases: 0,
      purchaseOffset: 0,
      savedOrderUrls: [],
      knownOrderIds: [],
      purchases: [],
      catalogCandidates: [],
    },
  };
  const tool = cubbyMcpExtension(
    purchaseAgentToolCatalog("purchase_repair"),
    async (_, args) => {
      expect(args).toMatchObject({ input: { scriptPage: true } });
      return { content: [], structuredContent: page };
    },
    async () => "host",
    "current-run",
    true,
    undefined,
    undefined,
    undefined,
    undefined,
    true,
  ).tools?.[0];
  if (!tool) throw Error("Missing repair context tool");
  const doc = {};
  const api = fromPartial<ToolExecutionApi>({
    taskId: "account-step",
    getTask: async () => fromPartial({ owner: "script" }),
    snapshot: async () =>
      fromPartial({ deadline: Date.now() + 10000, stopped: "" }),
    commit: vi.fn(async (write: (tx: unknown) => Promise<unknown>) =>
      write({ doc: async () => doc }),
    ),
  });
  await expect(
    tool.execute(
      { action: "repair_context", input: { scriptPage: true } },
      api,
      BACKGROUND_CONTEXT,
    ),
  ).rejects.toThrow(/reserved for the Run host/);
  for (let i = 0; i < 2; i++) {
    const result = await tool.execute(
      { action: "repair_context", input: {} },
      api,
      BACKGROUND_CONTEXT,
    );
    expect(result.structuredOutput).toEqual(page);
  }
  expect(doc).toEqual({
    accountScan: {
      revision,
      total: 0,
      loaded: 0,
      evidence: null,
      afterPurchase: null,
    },
  });
});

it.each([
  {
    label: "legacy classification wake",
    importOrder: false,
    wakeStatus: undefined,
    nextStatus: "classification_pending",
    delay: 20_000,
    nextRecheck: 1,
    lastRecheck: 2,
    result: { status: "ready" },
  },
  {
    label: "acquired receipt with an earlier import checkpoint",
    importOrder: true,
    wakeStatus: "import_pending",
    nextStatus: "classification_pending",
    delay: 10_000,
    nextRecheck: 0,
    lastRecheck: 2,
    result: {
      status: "import_verified",
      purchaseId: "PUR-2222",
      runId: "RUN-2222",
    },
  },
])(
  "parks receipt acquisition through $label",
  async ({
    importOrder,
    wakeStatus,
    nextStatus,
    delay,
    nextRecheck,
    lastRecheck,
    result,
  }) => {
    const emailId = "EML-22222";
    const pending = { emailId, status: "classification_pending" };
    const nextPending = { emailId, status: nextStatus };
    const ready = { emailId, ...result };
    const invoke = vi
      .fn()
      .mockResolvedValueOnce({ content: [], structuredContent: pending })
      .mockResolvedValueOnce({ content: [], structuredContent: nextPending })
      .mockResolvedValueOnce({ content: [], structuredContent: ready })
      .mockResolvedValueOnce({ content: [], structuredContent: nextPending })
      .mockResolvedValueOnce({
        content: [],
        structuredContent: nextPending,
        isError: true,
        _meta: { "cubby/error": { code: "RECEIPT_FAILED", message: "Failed" } },
      });
    const tool = cubbyMcpExtension(
      [
        {
          name: "run",
          description: "Receipt acquisition",
          inputSchema: { type: "object" },
        },
      ],
      invoke,
      async () => `generation-${invoke.mock.calls.length}`,
      "current-run",
      true,
      undefined,
      undefined,
      undefined,
      undefined,
      true,
    ).tools?.[0];
    if (!tool) throw new Error("Missing repair write tool");
    const input = {
      action: "investigation_mail_acquire",
      input: {
        candidate: "mail_" + "a".repeat(32),
        ...(importOrder && { importOrder: true }),
      },
      _runExecution: { operationId: "model-supplied", generation: "stale" },
    };
    const execute = (now: number, recheck?: number, status?: string) =>
      tool.execute(
        input,
        fromPartial<ToolExecutionApi>({
          taskId: "retain-receipt",
          getTask: async () => undefined,
          details: async () => {},
          now: () => now,
          ...(recheck !== undefined && {
            wake: fromPartial({}),
            checkpoint: { recheck, status },
          }),
        }),
        BACKGROUND_CONTEXT,
      );
    await expect(execute(100)).resolves.toMatchObject({
      kind: "sleep",
      until: 10_100,
      checkpoint: { recheck: 0 },
    });
    await expect(execute(10_100, 0, wakeStatus)).resolves.toMatchObject({
      kind: "sleep",
      until: 10_100 + delay,
      checkpoint: { recheck: nextRecheck, status: nextStatus },
    });
    await expect(
      execute(10_100 + delay, nextRecheck, nextStatus),
    ).resolves.toMatchObject({
      structuredOutput: ready,
    });
    await expect(
      execute(200_000, lastRecheck, nextStatus),
    ).resolves.toMatchObject({
      structuredOutput: nextPending,
    });
    await expect(execute(300_000, 0, nextStatus)).resolves.toMatchObject({
      isError: true,
      diagnostics: [{ code: "cubby:RECEIPT_FAILED" }],
    });
    expect(invoke).toHaveBeenCalledTimes(5);
    const operationId = invoke.mock.calls[0]?.[1]._runExecution.operationId;
    expect(operationId).toMatch(/^receipt:[a-f\d]{64}$/u);
    for (const [attempt, [name, args]] of invoke.mock.calls.entries())
      expect({ name, ...args }).toEqual({
        name: "run",
        action: input.action,
        _runExecution: {
          operationId,
          generation: `generation-${attempt}`,
          runId: "current-run",
        },
        input:
          attempt === 0 ? input.input : { ...input.input, statusOnly: true },
      });
    await expect(
      tool.execute(
        { ...input, input: { ...input.input, statusOnly: true } },
        fromPartial<ToolExecutionApi>({
          taskId: "retain-receipt",
          getTask: async () => undefined,
        }),
        BACKGROUND_CONTEXT,
      ),
    ).rejects.toThrow(/Only the Run host can set statusOnly/);
    expect(invoke).toHaveBeenCalledTimes(5);
  },
);

// Run the same compact tool before spending a model turn on a private case.
it.runIf(
  !process.env.CI && process.env.CUBBY_CAPTURE_REPLAY_LOCAL_ONLY === "1",
)("checks private history previews", async () => {
  const ids = new Set(process.env.CUBBY_CAPTURE_REPLAY_CASE?.split(",") ?? []);
  if (!ids.size) throw Error("Expected private history cases");
  const { parseReplayJson } = await import("tooling/e2e/subscription-replay");
  for (const id of ids) {
    const { readFile } = await import("node:fs/promises");
    const { isAbsolute, join } = await import("node:path");
    const dir = process.env.CUBBY_CAPTURE_REPLAY_DIR;
    if (!dir || !isAbsolute(dir) || !/^[a-f0-9]{24}$/.test(id))
      throw Error("Expected a private capture directory and case ID");
    const { browserCommandObservation } =
      await import("@cubby/schemas/browser-repair");
    const { normalizeBrowserDomain } =
      await import("@cubby/schemas/values/browser-domains");
    const { scopeObservationLinks } =
      await import("~/domains/retailer-capture/server/operations/browser-command-lifecycle");
    const parsed = z
      .object({
        id: z.literal(id),
        observation: browserCommandObservation,
        expected: z.object({
          destinations: z.record(z.string(), z.url()),
          photoRefs: z.array(z.string()).optional(),
        }),
      })
      .safeParse(
        parseReplayJson(
          await readFile(join(dir, id + ".json"), "utf8"),
          "history",
        ),
      );
    if (!parsed.success) throw Error("Expected a reviewed history");
    const { observation, expected } = parsed.data;
    const domain = normalizeBrowserDomain(observation.finalUrl);
    const targets = Object.values(expected.destinations);
    if (
      !domain ||
      !targets.length ||
      observation.url !== observation.finalUrl ||
      observation.kind !== "order_list" ||
      observation.challenge.detected ||
      observation.incomplete
    )
      throw Error("Expected a readable history with destinations");
    const denied = scopeObservationLinks(observation, []);
    expect(denied.links.length).toBe(0);
    expect(denied.positions?.length ?? 0).toBe(0);
    const scoped = scopeObservationLinks(observation, [domain]);
    const { preview } = await readHistoryPreview(scoped);
    const { preview: automatic } = await readHistoryPreview(
      scoped,
      undefined,
      "auto",
    );
    expect(
      JSON.stringify(automatic.flow) === JSON.stringify(preview.flow),
    ).toBe(true);
    const refs = new Set(
      preview.flow?.filter(Array.isArray).map((token) => token[0]) ?? [],
    );
    for (const link of preview.links ?? []) refs.add(link.ref);
    const urls = new Set(
      scoped.links.filter((l) => refs.has(l.ref)).map((l) => l.href),
    );
    const keys = new Map(preview.images.map((i) => [i.ref, i.stagedMediaKey]));
    const missing = targets.filter((url) => !urls.has(url)).length;
    const missingPhotos =
      expected.photoRefs?.filter((ref) => !refs.has(ref) && !keys.has(ref))
        .length ?? 0;
    const missingKeys = scoped.images.filter(
      (i) => i.stagedMediaKey && keys.get(i.ref) !== i.stagedMediaKey,
    ).length;
    expect({ missing, missingPhotos, missingKeys }).toEqual({
      missing: 0,
      missingPhotos: 0,
      missingKeys: 0,
    });
  }
});

it.each([
  ["purchase_import", ["prepare", "commit"], "operation_status"],
  ["purchase_import_read", ["operation_status"], "commit"],
] as const)(
  "publishes only actions %s can execute in a receipt repair",
  (name, actions, wrongAction) => {
    const entry = purchaseAgentToolCatalog("purchase_repair", "repair").find(
      (tool) => tool.name === name,
    );
    expect(entry?.description).not.toContain("describe");
    expect(entry?.inputSchema).toMatchObject({
      properties: {
        action: { enum: actions },
        input: { type: "object" },
      },
    });

    const parse = (action: string) =>
      investigationReceiptCall.safeParse({
        kind: "call",
        tool: name,
        args: { action, input: {} },
        operationId: "synthetic-operation",
        generation: "synthetic-generation",
      }).success;
    expect(actions.map(parse)).toEqual(actions.map(() => true));
    expect(parse(wrongAction)).toBe(false);
    expect(parse("describe")).toBe(false);
  },
);
