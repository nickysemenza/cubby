import { MAIL_READ_RESPONSE_MAX_BYTES } from "@cubby/schemas/mailbox-research";
import { investigationReceiptCall } from "@cubby/schemas/purchase-agent-services";
import { DECISION_MODEL } from "@cubby/schemas/values/ai/models";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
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

import { summarizeObservationForModel } from "./browser-preview";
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

function taskMemo(values = new Map<string, unknown>()) {
  return async (name: string, ...args: unknown[]) => {
    if (args.length === 2 && !values.has(name)) values.set(name, args[0]);
    return values.get(name);
  };
}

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

  /** Failure: the cap measurement skips an original attachment's descriptor
   * while the adapter re-emits it as text, so a long filename pushes the
   * agent's text past the cap and Pi cuts the read. */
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
      memo: taskMemo(values),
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

  async function prepareWithMock(
    orders: object[],
    mail: boolean,
    operationId?: string,
  ) {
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
    return invoke.mock.calls[0]?.[1];
  }

  it("assigns order and line IDs that replay with the call and change with a new operation", async () => {
    const sent = async (
      orders: object[],
      operationId?: string,
      mail = true,
    ) => {
      return z
        .object({
          input: z.object({ orders: z.array(z.record(z.string(), z.json())) }),
        })
        .parse(await prepareWithMock(orders, mail, operationId)).input.orders;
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
    // Caller-supplied identities must never override host-assigned order/line IDs.
    const spoofed = await sent(
      [
        {
          ...two,
          stableOrderId: "spoofed-order",
          itemOperationId: "spoofed-op",
          extractionRevision: "spoofed-rev",
          lineIds: ["spoofed-line"],
        },
      ],
      "again:prepare-1",
    );
    expect(spoofed).toEqual([
      {
        ...two,
        stableOrderId: again[0]?.stableOrderId,
        itemOperationId: again[0]?.itemOperationId,
        extractionRevision: "mail-extraction@2",
        lineIds: ["line-1", "line-2"],
      },
    ]);
  });

  it("sends inline quotes to the preparation writer in the stored form", async () => {
    const prepare = async (candidates: object[], mail = true) => {
      const orders = candidates.map((candidate) => ({
        extraction: { status: "ready", candidate },
      }));
      const args = z
        .object({
          input: z.object({
            orders: z.array(
              z.object({ extraction: z.object({ candidate: z.unknown() }) }),
            ),
          }),
          _runExecution: z.object({ operationId: z.string() }),
        })
        .parse(await prepareWithMock(orders, mail));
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
    const fenced: { input: unknown }[] = [];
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
    expect(fenced.map((value) => value.input)).toEqual([input, explicit]);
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

  function resolveWithClaim(next: JsonValue) {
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
    return resolve.execute(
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
  }

  it.each([
    [{ kind: "none" }, true],
    [{ kind: "none", remaining: 1 }, false],
    [{ kind: "retry" }, false],
    [null, false],
  ] as const)(
    "only ends a resolved batch on an exact empty claim %j",
    async (next, terminal) => {
      const result = await resolveWithClaim(next);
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
    const result = await resolveWithClaim(next);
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

it.each(["missing_url", "clarification"])(
  "refuses a new %s handoff even without an account date bound",
  async (kind) => {
    const memo = vi.fn();
    const loadContext = vi.fn();
    const tool = browserRepairExtension({
      services: () => {
        throw Error("No browser needed");
      },
      generationFor: async () => "synthetic-generation",
      loadContext,
    }).tools?.find((tool) => tool.name === "ask_member");
    if (!tool) throw Error("Missing member tool");
    expect(
      await tool.execute(
        { kind, prompt: "Supply the order page" },
        fromPartial<ToolExecutionApi>({ memo }),
        BACKGROUND_CONTEXT,
      ),
    ).toMatchObject({ isError: true });
    expect(memo).not.toHaveBeenCalled();
    expect(loadContext).not.toHaveBeenCalled();
  },
);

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
  for (const input of [args, { ...args, sourcePage: {} }]) {
    expect(await tool.execute(input, api, BACKGROUND_CONTEXT)).toMatchObject({
      isError: true,
    });
    expect(reads.splice(0)).toEqual([undefined]);
  }
  expect(
    await tool.execute(
      { ...args, sourcePage, openUrl: openUrl + "/other" },
      api,
      BACKGROUND_CONTEXT,
    ),
  ).toMatchObject({ isError: true });
  expect(reads.splice(0)).toEqual([undefined, sourcePage]);
  expect(memo).not.toHaveBeenCalled();
  await expect(
    tool.execute({ ...args, sourcePage }, api, BACKGROUND_CONTEXT),
  ).rejects.toThrow("Reached verified handoff");
  expect(reads.splice(0)).toEqual([undefined, sourcePage]);
  const observed = (generation: string) =>
    snapshot.mockResolvedValue({
      pages: { p1: { generation, url: openUrl, links: {} } },
    });
  observed("old-generation");
  await expect(
    tool.execute({ ...args, sourcePage: stalePage }, api, BACKGROUND_CONTEXT),
  ).rejects.toThrow("Stale selection");
  expect(reads.splice(0)).toEqual([undefined, stalePage]);
  observed("synthetic-generation");
  await expect(
    tool.execute({ ...args, sourcePage: stalePage }, api, BACKGROUND_CONTEXT),
  ).rejects.toThrow("Reached verified handoff");
  expect(reads).toEqual([undefined]);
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
  const api = fromPartial<ToolExecutionApi>({
    memo: taskMemo(),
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

it("follows an order by the reference printed in its history", async () => {
  const url = "https://shop.example/orders";
  const orderUrl = url + "/syn-1001";
  const text = "Order SYN-1001 View order\nOrder SYN-1002 Details";
  const observation = {
    url,
    finalUrl: url,
    origin: new URL(url).origin,
    title: "Order history",
    kind: "order_list" as const,
    headings: [],
    text,
    images: [],
    links: [
      {
        ref: "l1",
        kind: "other" as const,
        label: "View order",
        href: orderUrl,
      },
      {
        ref: "l2",
        kind: "order" as const,
        label: "Details",
        href: url + "/syn-1002",
      },
    ],
    positions: [
      { ref: "l1", offset: text.indexOf("View order") },
      { ref: "l2", offset: text.indexOf("Details") },
    ],
    visibleOrders: [{ orderId: "SYN-1001", linkRef: "l1" }],
    tables: [],
    identifiers: {},
    challenge: { detected: false },
    truncated: false,
    observedAt: new Date().toISOString(),
  };
  const enqueueBrowserCommand = vi
    .fn()
    .mockResolvedValueOnce({
      status: "already_completed",
      commandId: crypto.randomUUID(),
      observation,
    })
    .mockResolvedValueOnce({
      status: "queued",
      commandId: crypto.randomUUID(),
      url: orderUrl,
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
    return fromPartial<ToolExecutionApi>({
      taskId,
      memo: taskMemo(),
      commit: vi.fn(async (write: (tx: unknown) => Promise<unknown>) =>
        write({ doc: async () => doc }),
      ),
      snapshot: vi.fn(async () => doc),
      details: vi.fn(),
      now: () => Date.now(),
    });
  };
  const readResult = await browserRead.execute(
    { url, reason: "Inspect order history" },
    makeApi("read-orders"),
    BACKGROUND_CONTEXT,
  );
  const block = "output" in readResult ? readResult.output?.[0] : undefined;
  if (block?.type !== "text") throw Error("Expected text preview");
  expect(JSON.parse(block.text)).toMatchObject({
    pageRef: "p1",
    text: "Order SYN-1001 [l1] View order\nOrder SYN-1002 [l2] Details",
    visibleOrders: [{ orderId: "SYN-1001", linkRef: "l1" }],
  });
  const follow = (linkRef: string | string[], taskId: string) =>
    browserFollow.execute(
      { pageRef: "p1", linkRef, reason: "Open order page" },
      makeApi(taskId),
      BACKGROUND_CONTEXT,
    );
  expect(await follow(["l1", "unknown"], "bad-group")).toMatchObject({
    isError: true,
  });
  expect(enqueueBrowserCommand).toHaveBeenCalledTimes(1);
  expect(await follow("l1", "follow-order")).toMatchObject({ kind: "sleep" });
  expect(enqueueBrowserCommand).toHaveBeenLastCalledWith(
    expect.objectContaining({
      kind: "follow",
      url: orderUrl,
      generation: "synthetic-generation",
    }),
  );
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
    const api = fromPartial<ToolExecutionApi>({
      snapshot: vi.fn(async () => ({ pages })),
      memo: taskMemo(),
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
    const grouped = codemodeSection(catalog, 0);
    expect(grouped).toContain(repair ? name : "cubby");
    const flat = repair
      ? undefined
      : codemodeSection(
          {
            tools: catalog.tools.map((tool) => ({
              ...tool,
              namespace: undefined,
            })),
            namespaces: [],
          },
          0,
        );
    expect(flat !== undefined && (grouped?.length ?? 0) > flat.length).toBe(
      false,
    );
  },
);

it("tracks a Code Mode account read once without exposing private progress state", async () => {
  const revision = "a".repeat(64);
  const row = {
    shortcode: "PUR-2222",
    orderId: "SYN-1001",
    statedTotal: 4,
    locatorDetailUrl: null,
    orderUrl: null,
  };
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
      totalPurchases: 1,
      purchaseOffset: 0,
      savedOrderUrls: [],
      knownOrderIds: [],
      purchases: [
        {
          ...row,
          vendorShortcode: null,
          vendorAccountShortcode: "VAC-TEST1",
          vendorName: "Synthetic",
          vendorWebsite: null,
          purchaseDate: null,
          currency: "USD",
          notes: null,
          expenses: [],
          products: [],
          linkedTransactions: [],
          emails: [],
          shopOrders: [],
          shipments: [],
        },
      ],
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
  const doc: { accountScan?: unknown } = {};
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
  const read = () =>
    tool.execute(
      { action: "repair_context", input: {} },
      api,
      BACKGROUND_CONTEXT,
    );
  expect((await read()).structuredOutput).toEqual(page);
  expect(doc).toEqual({
    accountScan: {
      revision,
      total: 1,
      loaded: 1,
      orders: [row],
      evidence: null,
      afterPurchase: null,
    },
  });
  const recorded = doc.accountScan;
  expect((await read()).structuredOutput).toEqual(page);
  expect(doc.accountScan).toBe(recorded);
  expect(doc.accountScan).toMatchObject({ loaded: 1, orders: [row] });
});

it.each([
  {
    label: "legacy classification wake",
    importOrder: false,
    wakeStatus: undefined,
    delay: 20_000,
    nextRecheck: 1,
    result: { status: "ready" },
  },
  {
    label: "acquired receipt with an earlier import checkpoint",
    importOrder: true,
    wakeStatus: "import_pending",
    delay: 10_000,
    nextRecheck: 0,
    result: {
      status: "import_verified",
      purchaseId: "PUR-2222",
      runId: "RUN-2222",
    },
  },
])(
  "parks receipt acquisition through $label",
  async ({ importOrder, wakeStatus, delay, nextRecheck, result }) => {
    const emailId = "EML-22222";
    const nextStatus = "classification_pending";
    const pending = { emailId, status: nextStatus };
    const ready = { emailId, ...result };
    const invoke = vi
      .fn()
      .mockResolvedValueOnce({ content: [], structuredContent: pending })
      .mockResolvedValueOnce({ content: [], structuredContent: pending })
      .mockResolvedValueOnce({ content: [], structuredContent: ready })
      .mockResolvedValueOnce({ content: [], structuredContent: pending })
      .mockResolvedValueOnce({
        content: [],
        structuredContent: pending,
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
    await expect(execute(200_000, 2, nextStatus)).resolves.toMatchObject({
      structuredOutput: pending,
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
  const dir = process.env.CUBBY_CAPTURE_REPLAY_DIR;
  const { isAbsolute, join } = await import("node:path");
  if (!dir || !isAbsolute(dir))
    throw Error("Expected a private capture directory");
  const { readFile } = await import("node:fs/promises");
  const { parseReplayJson } = await import("tooling/e2e/subscription-replay");
  const { browserCommandObservation } =
    await import("@cubby/schemas/browser-repair");
  const { normalizeBrowserDomain } =
    await import("@cubby/schemas/values/browser-domains");
  const { browserOrderKey } =
    await import("@cubby/schemas/values/browser-order");
  const { scopeObservationLinks } =
    await import("~/domains/retailer-capture/server/operations/browser-command-lifecycle");
  const previewFields = z.object({
    text: z.string(),
    otherLinks: z.string().optional(),
    images: z
      .array(
        z.object({
          ref: z.string(),
          stagedMediaKey: z.string().optional(),
        }),
      )
      .optional(),
  });
  for (const id of ids) {
    if (!/^[a-f0-9]{24}$/.test(id))
      throw Error("Expected a private capture case ID");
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
    const targets = Object.entries(expected.destinations);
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
    const summary = summarizeObservationForModel("p1", scoped, true);
    const preview = previewFields.safeParse(summary);
    if (!preview.success) throw Error("Expected a compact history preview");
    const { text, otherLinks = "", images = [] } = preview.data;
    const references = (value: string) =>
      Array.from(value.matchAll(/\[([li]\d+)(?=[ \]])/gu), ([, ref]) => ref);
    const shownInText = new Set(references(text));
    const shownLinks = new Set([...shownInText, ...references(otherLinks)]);
    const shownImages = new Map(
      images.map((image) => [image.ref, image.stagedMediaKey]),
    );
    const hrefByRef = new Map(scoped.links.map(({ ref, href }) => [ref, href]));
    const destinations = new Map(
      scoped.visibleOrders
        ?.filter(({ linkRef }) => shownLinks.has(linkRef))
        .map(({ orderId, linkRef }) => [
          browserOrderKey(orderId),
          hrefByRef.get(linkRef),
        ]),
    );
    const missing = targets.filter(
      ([orderId, url]) => destinations.get(browserOrderKey(orderId)) !== url,
    ).length;
    const missingPhotos =
      expected.photoRefs?.filter(
        (ref) => !shownInText.has(ref) && !shownImages.has(ref),
      ).length ?? 0;
    const missingKeys = scoped.images.filter(
      ({ ref, stagedMediaKey }) =>
        stagedMediaKey && shownImages.get(ref) !== stagedMediaKey,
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
