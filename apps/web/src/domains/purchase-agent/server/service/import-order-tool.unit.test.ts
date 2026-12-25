import {
  extractedOrderInput,
  extractedMailOrderInput,
  extractionProposalIdentity,
} from "@cubby/schemas/extracted-order";
import { EXTRACT_ORDER_TOOL } from "@cubby/schemas/import-run-agent";
import {
  commitPurchaseImportInput,
  preparePurchaseImportInput,
} from "@cubby/schemas/purchase-import";
import { sha256Hex } from "@cubby/schemas/values/sha256";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { validateToolArguments, type JsonObject } from "@earendil-works/pi-ai";
import type { ToolExecutionApi } from "@earendil-works/pi-durable";
import { fromPartial } from "@total-typescript/shoehorn";
import { describe, expect, it } from "vite-plus/test";
import { z } from "zod";

import { mailAttemptOutcome } from "./cubby-mcp";
import {
  importExtractedOrderTool,
  repairedExtraction,
} from "./import-order-tool";
import { handoffWork } from "./work-item-context";

const runId = "10000000-0000-4000-8000-000000000001";
const mail = {
  mailboxId: "synthetic-mailbox",
  messageId: "synthetic-order",
  checksum: "a".repeat(64),
};
const sourceText =
  "Order SYN-100 on 2026-09-20. Synthetic mug 1 x $12.00. Total $12.00.";
const ordinaryMail = { ...mail, text: sourceText };
const extraction = {
  source: { kind: "mail", ...mail },
  vendor: { name: "Synthetic Shop" },
  extraction: {
    status: "ready",
    candidate: {
      orderId: "SYN-100",
      sourceReferences: {
        orderId: "Order SYN-100",
        orderedAt: "2026-09-20",
        printedGrandTotal: "Total $12.00",
        lines: ["Synthetic mug 1 x $12.00"],
        payments: [],
      },
      orderedAt: "2026-09-20",
      merchant: "Synthetic Shop",
      currency: "USD",
      printedGrandTotal: 12,
      lines: [
        {
          title: "Synthetic mug",
          amount: 12,
          quantity: 1,
          lineKind: "principal",
        },
      ],
      payments: [],
    },
  },
  products: [{ kind: "new" }],
};

it("accepts deterministic extracts without mail excerpts and preserves the digest of a retained mail attempt", async () => {
  const { sourceReferences: _references, ...candidate } =
    extraction.extraction.candidate;
  for (const kind of ["receipt_photo", "vendor_export"]) {
    const proposal = {
      ...extraction,
      source: {
        kind,
        externalKey: "synthetic-original",
        checksum: mail.checksum,
      },
      extraction: { status: "ready", candidate },
    };
    expect(extractedOrderInput.safeParse(proposal).success).toBe(true);
    expect(extractedMailOrderInput.safeParse(proposal).success).toBe(false);
  }
  const { source: _source, ...fields } =
    extractedMailOrderInput.parse(extraction);
  expect(
    await extractionProposalIdentity(extractedMailOrderInput.parse(extraction)),
  ).toBe(await sha256Hex(JSON.stringify({ mail, ...fields })));
});

function writerPeer(
  options: {
    candidate?: boolean;
    conflict?: boolean;
    unknownCommit?: boolean;
    uncertainCommit?: boolean;
    staleCommits?: number;
    refusal?: string;
    next?: object;
  } = {},
) {
  const effects: { action: string; operation: string }[] = [];
  const commits: string[] = [];
  const claims: string[] = [];
  const keys: (string | undefined)[] = [];
  const api = fromPartial<ToolExecutionApi>({
    executeTool: async (
      name: string,
      args: JsonObject,
      _context: unknown,
      call?: { key?: string },
    ) => {
      keys.push(call?.key);
      if (name === "claim_next_import_work") {
        claims.push(name);
        return fromPartial({
          isError: false,
          diagnostics: [],
          structuredOutput: JSON.stringify(options.next ?? { kind: "none" }),
        });
      }
      expect(name).toBe("mcp__cubby__purchase_import");
      const fields = zObject(args.input);
      if (args.action === "prepare") {
        const parsed = preparePurchaseImportInput.parse({
          ...fields,
          _runExecution: args._runExecution,
        });
        effects.push({
          action: "prepare",
          operation: parsed._runExecution.operationId,
        });
        if (options.refusal)
          return fromPartial({
            isError: true,
            diagnostics: [
              {
                severity: "error",
                code: `cubby:${options.refusal}`,
                message: "Synthetic input refusal",
              },
            ],
          });
        const order = parsed.orders[0];
        if (!order) throw new Error("Synthetic preparation has no order");
        return fromPartial({
          isError: false,
          diagnostics: [],
          structuredOutput: JSON.stringify({
            runId: "RUN-2222",
            operationId: `canonical-prepared-receipt${options.staleCommits ? commits.length : ""}`,
            status: "running",
            orders: [
              {
                ...order,
                orderId: "SYN-100",
                targetFingerprint: "b".repeat(64),
                evidenceFingerprint: "c".repeat(64),
                vendorCandidates: [],
                lines: [
                  {
                    stableLineId: "line-1",
                    title: "Synthetic mug",
                    amount: 12,
                    identifiers: {},
                    requiresProductResolution: true,
                    candidates: options.candidate
                      ? [
                          {
                            productId: "PRD-2222",
                            name: "Synthetic mug",
                            brandName: null,
                            model: null,
                            exactIdentifierMatch: true,
                            exactNameMatch: true,
                          },
                        ]
                      : [],
                  },
                ],
              },
            ],
          }),
        });
      }
      const parsed = commitPurchaseImportInput.parse({
        ...fields,
        _runExecution: args._runExecution,
      });
      effects.push({
        action: "commit",
        operation: parsed._runExecution.operationId,
      });
      commits.push(parsed.prepareOperationId);
      if (options.uncertainCommit)
        return fromPartial({
          isError: true,
          diagnostics: [
            {
              code: "cubby:RUN_OPERATION_OUTCOME_UNCERTAIN",
              message: "Synthetic uncertain receipt",
            },
          ],
        });
      if (commits.length <= (options.staleCommits ?? 0))
        return fromPartial({
          isError: true,
          diagnostics: [
            {
              code: "cubby:PURCHASE_IMPORT_PREPARATION_STALE",
              message: "Synthetic change before commit",
            },
          ],
        });
      if (options.unknownCommit && commits.length === 1)
        return fromPartial({
          isError: true,
          diagnostics: [{ message: "Synthetic response lost after commit" }],
        });
      return fromPartial({
        isError: false,
        diagnostics: [],
        structuredOutput: JSON.stringify({
          runId: "RUN-2222",
          operationId: parsed._runExecution.operationId,
          status: "needs_review",
          items: [
            {
              stableOrderId: parsed.resolutions[0]?.stableOrderId,
              outcome: options.conflict ? "conflict" : "created",
              purchaseId: options.conflict ? null : "PUR-2222",
              findingCount: 0,
              ...(options.conflict
                ? {
                    totalMismatch: { printedMinor: "1100", linesMinor: "1000" },
                  }
                : {}),
            },
          ],
        }),
      });
    },
  });
  return { api, effects, commits, claims, keys };
}

// Optional fields must pass through the same JSON boundary as MCP transport.
const zObject = (value: unknown) => z.record(z.string(), z.json()).parse(value);

describe("ordinary Email extraction", () => {
  it("binds each quote to its row without changing retained attempt identity", async () => {
    const candidate = extraction.extraction.candidate;
    const {
      lines,
      payments: _payments,
      ...header
    } = candidate.sourceReferences;
    const cited = {
      ...candidate,
      sourceReferences: header,
      lines: candidate.lines.map((line, i) => ({ ...line, quote: lines[i] })),
      payments: [{ amount: 12, quote: "Paid by card" }],
    };
    const input = (value: unknown) => ({
      ...extraction,
      extraction: { status: "ready", candidate: value },
    });
    const parsed = extractedMailOrderInput.parse(input(cited));
    const retained = extractedMailOrderInput.parse(
      input({
        ...candidate,
        payments: [{ amount: 12 }],
        sourceReferences: {
          ...candidate.sourceReferences,
          payments: ["Paid by card"],
        },
      }),
    );
    expect(JSON.stringify(parsed)).toEqual(JSON.stringify(retained));
    expect(await extractionProposalIdentity(parsed)).toBe(
      await extractionProposalIdentity(retained),
    );
    for (const invalid of [
      { ...cited, lines: candidate.lines },
      { ...cited, payments: [{ amount: 12 }] },
      { ...cited, sourceReferences: candidate.sourceReferences },
      { ...cited, sourceReferences: { ...header, lines } },
    ])
      expect(extractedMailOrderInput.safeParse(input(invalid)).success).toBe(
        false,
      );
    const peer = writerPeer();
    const tool = importExtractedOrderTool(runId, () => ordinaryMail);
    // Durable model calls pass through both steps before admission.
    const validate = (args: unknown) =>
      validateToolArguments(tool, {
        type: "toolCall",
        id: "recovery",
        name: tool.name,
        arguments: zObject(
          tool.prepareArguments ? tool.prepareArguments(args) : args,
        ),
      });
    const before = JSON.stringify(retained);
    const replayed = validate(retained);
    expect(JSON.stringify(extractedMailOrderInput.parse(replayed))).toBe(
      before,
    );
    expect(JSON.stringify(retained)).toBe(before);
    expect(validate(replayed)).toEqual(replayed);
    expect(() =>
      validate(
        input({ ...cited, sourceReferences: candidate.sourceReferences }),
      ),
    ).toThrow("unknown field");
    expect(() =>
      validate(
        input({
          ...candidate,
          sourceReferences: {
            ...candidate.sourceReferences,
            lines: [...lines, "extra"],
          },
        }),
      ),
    ).toThrow("one quote per retained line and payment");
    const missing = await tool.execute(
      zObject(input({ ...cited, lines: candidate.lines })),
      peer.api,
      BACKGROUND_CONTEXT,
    );
    expect(missing.structuredOutput).toMatchObject({
      kind: "incomplete",
      reason: expect.stringContaining("lines.0.quote"),
    });
    const result = await tool.execute(
      zObject(input(cited)),
      peer.api,
      BACKGROUND_CONTEXT,
    );
    expect(result.structuredOutput).toMatchObject({
      kind: "incomplete",
      reason: expect.stringContaining("payments[0].quote"),
    });
    expect(peer.effects).toEqual([]);
    const valid = await tool.execute(
      zObject(input({ ...cited, payments: [] })),
      peer.api,
      BACKGROUND_CONTEXT,
    );
    expect(valid.structuredOutput).toMatchObject({ kind: "commit_result" });
  });
  it("accounts for a call by the arguments Pi repairs it to", async () => {
    const { candidate } = extraction.extraction;
    const [line] = candidate.lines;
    const { lines, payments: _none, ...header } = candidate.sourceReferences;
    const call = (value: object, fields: object = {}) => ({
      type: "toolCall" as const,
      id: "one-call",
      name: EXTRACT_ORDER_TOOL,
      arguments: zObject({
        ...extraction,
        extraction: {
          ...fields,
          status: "ready",
          candidate: {
            ...candidate,
            sourceReferences: header,
            lines: [{ ...line, quote: lines[0], ...value }],
          },
        },
      }),
    });
    const identity = async (made: ReturnType<typeof call>) => {
      const parsed = extractedMailOrderInput.safeParse(made.arguments).data;
      return parsed && (await extractionProposalIdentity(parsed));
    };
    const clean = call({});
    expect(await identity(clean)).toBeDefined();
    for (const written of [
      call({ quantity: "1" }),
      call({ amount: "12" }),
      call({}, { reason: null }),
    ]) {
      expect(await identity(written)).toBeUndefined();
      expect(repairedExtraction(written)).toEqual(clean);
    }
    expect(repairedExtraction(clean)).toEqual(clean);
    const malformed = call({ quantity: "one" });
    expect(repairedExtraction(malformed)).toBe(malformed);
  });
  it("prepares omitted decisions without booking a Product and replays as explicit nulls", async () => {
    const { products: _products, ...facts } = extraction;
    const peer = writerPeer({ candidate: true });
    const tool = importExtractedOrderTool(runId, () => ordinaryMail);
    expect(tool.parameters.required).not.toContain("products");
    const canonical = extractedMailOrderInput.parse(facts);
    expect(canonical.products).toEqual([null]);
    expect(await extractionProposalIdentity(canonical)).toBe(
      await extractionProposalIdentity(
        extractedOrderInput.parse({ ...facts, products: [null] }),
      ),
    );
    const result = await tool.execute(facts, peer.api, BACKGROUND_CONTEXT);
    expect(result.structuredOutput).toMatchObject({
      kind: "needs_resolution",
      preparation: { operationId: "canonical-prepared-receipt" },
    });
    // Commit takes only the preparation's ID; Pi once sent the order's.
    expect(JSON.stringify(result)).not.toContain("itemOperationId");
    expect(mailAttemptOutcome(EXTRACT_ORDER_TOOL, result)).toBe("complete");
    expect(peer.effects.map((effect) => effect.action)).toEqual(["prepare"]);
    expect(peer.claims).toEqual([]);
    expect(
      extractedMailOrderInput.safeParse({ ...facts, products: [] }).success,
    ).toBe(false);
    expect(extractedOrderInput.safeParse(facts).success).toBe(false);
  });

  it.each([false, true])(
    "uses the canonical preparation receipt and preserves commit conflict=%s on replay",
    async (conflict) => {
      const peer = writerPeer({ conflict });
      const tool = importExtractedOrderTool(runId, () => ordinaryMail);
      const first = await tool.execute(
        extraction,
        peer.api,
        BACKGROUND_CONTEXT,
      );
      const replay = await tool.execute(
        extraction,
        peer.api,
        BACKGROUND_CONTEXT,
      );
      expect(first.structuredOutput).toMatchObject({
        kind: "commit_result",
        result: {
          items: [
            conflict
              ? {
                  outcome: "conflict",
                  totalMismatch: { printedMinor: "1100", linesMinor: "1000" },
                }
              : { outcome: "created" },
          ],
        },
      });
      expect(replay.structuredOutput).toEqual(first.structuredOutput);
      expect(peer.commits).toEqual([
        "canonical-prepared-receipt",
        "canonical-prepared-receipt",
      ]);
      expect(peer.effects.slice(0, 2)).toEqual(peer.effects.slice(2));
      expect(peer.claims).toHaveLength(conflict ? 0 : 2);
    },
  );

  it("recovers only uncertain writer outcomes before advancing", async () => {
    const peer = writerPeer({ unknownCommit: true });
    const result = await importExtractedOrderTool(
      runId,
      () => ordinaryMail,
    ).execute(extraction, peer.api, BACKGROUND_CONTEXT);
    expect(result.structuredOutput).toMatchObject({
      kind: "commit_result",
      result: { items: [{ outcome: "created" }] },
    });
    expect(
      peer.effects
        .filter((effect) => effect.action === "commit")
        .map((effect) => effect.operation),
    ).toEqual([peer.effects[1]?.operation, peer.effects[1]?.operation]);
    expect(peer.claims).toHaveLength(1);
    const refused = writerPeer({ refusal: "INVALID_INPUT" });
    const refusal = await importExtractedOrderTool(
      runId,
      () => ordinaryMail,
    ).execute(extraction, refused.api, BACKGROUND_CONTEXT);
    expect(refusal.diagnostics).toMatchObject([
      { code: "cubby:INVALID_INPUT" },
    ]);
    expect(refused.effects.map((effect) => effect.action)).toEqual(["prepare"]);
    expect(refused.claims).toEqual([]);
    const deadline = writerPeer({ refusal: "MCP_TOOL_DEADLINE_EXCEEDED" });
    const retryable = await importExtractedOrderTool(
      runId,
      () => ordinaryMail,
    ).execute(extraction, deadline.api, BACKGROUND_CONTEXT);
    expect(retryable.structuredOutput).toMatchObject({
      kind: "operation_error",
      stage: "prepare",
    });
    const gatewayOutage = writerPeer({ refusal: "AI_GATEWAY_UNAVAILABLE" });
    const transientPrepare = await importExtractedOrderTool(
      runId,
      () => ordinaryMail,
    ).execute(extraction, gatewayOutage.api, BACKGROUND_CONTEXT);
    expect(transientPrepare.structuredOutput).toMatchObject({
      kind: "operation_error",
      stage: "prepare",
    });
    const uncertain = writerPeer({ uncertainCommit: true });
    const held = await importExtractedOrderTool(
      runId,
      () => ordinaryMail,
    ).execute(extraction, uncertain.api, BACKGROUND_CONTEXT);
    expect(held.structuredOutput).toMatchObject({
      kind: "operation_error",
      stage: "commit",
    });
    expect(uncertain.effects.map((effect) => effect.action)).toEqual([
      "prepare",
      "commit",
    ]);
    expect(uncertain.claims).toEqual([]);
  });

  it.each([
    [1, "commit_result"],
    [2, "writer_refusal"],
  ])(
    "prepares once more when a commit was stale %i times",
    async (staleCommits, kind) => {
      const peer = writerPeer({ staleCommits });
      const result = await importExtractedOrderTool(
        runId,
        () => ordinaryMail,
      ).execute(extraction, peer.api, BACKGROUND_CONTEXT);
      expect(result.structuredOutput).toMatchObject({ kind });
      expect(peer.effects.map(({ action }) => action)).toEqual([
        "prepare",
        "commit",
        "prepare",
        "commit",
      ]);
      expect(new Set(peer.effects.map((row) => row.operation)).size).toBe(4);
      expect(new Set(peer.keys).size).toBe(peer.keys.length);
    },
  );

  it.each([
    { kind: "new" },
    { kind: "unresolved", reason: "I have not seen the catalog variants yet" },
  ])(
    "returns preparation candidates before accepting a $kind decision",
    async (decision) => {
      const peer = writerPeer({ candidate: true });
      const result = await importExtractedOrderTool(
        runId,
        () => ordinaryMail,
      ).execute(
        { ...extraction, products: [decision] },
        peer.api,
        BACKGROUND_CONTEXT,
      );
      expect(result.structuredOutput).toMatchObject({
        kind: "needs_resolution",
        preparation: { operationId: "canonical-prepared-receipt" },
      });
      expect(mailAttemptOutcome(EXTRACT_ORDER_TOOL, result)).toBe("complete");
      expect(peer.effects.map((effect) => effect.action)).toEqual(["prepare"]);
    },
  );

  it("preserves an unresolved variant when preparation has no candidates", async () => {
    const peer = writerPeer();
    const result = await importExtractedOrderTool(
      runId,
      () => ordinaryMail,
    ).execute(
      {
        ...extraction,
        products: [
          { kind: "unresolved", reason: "The receipt omits the size" },
        ],
      },
      peer.api,
      BACKGROUND_CONTEXT,
    );
    expect(result.structuredOutput).toMatchObject({ kind: "commit_result" });
    expect(peer.effects.map((effect) => effect.action)).toEqual([
      "prepare",
      "commit",
    ]);
  });

  it.each([
    ["open_total", ["prepare"]],
    ["sum_mismatch", []],
  ])(
    "prepares a total above its priced items only as %s",
    async (reason, writes) => {
      const { products: _products, ...facts } = extraction;
      const { candidate } = facts.extraction;
      const peer = writerPeer({ candidate: true });
      await importExtractedOrderTool(runId, () => ordinaryMail).execute(
        {
          ...facts,
          extraction: {
            status: "needs_review",
            reason,
            detail: "Synthetic items leave part of the total open.",
            candidate: {
              ...candidate,
              lines: candidate.lines.map((line) => ({ ...line, amount: 10 })),
            },
          },
        },
        peer.api,
        BACKGROUND_CONTEXT,
      );
      expect(peer.effects.map((effect) => effect.action)).toEqual(writes);
    },
  );

  it("does not write without the current complete checksum-bound evidence", async () => {
    const peer = writerPeer();
    const ordinaryTool = importExtractedOrderTool(runId, () => ordinaryMail);
    const advertised = z
      .object({
        properties: z.object({
          extraction: z.object({
            properties: z.object({
              candidate: z.object({ required: z.array(z.string()) }),
            }),
          }),
        }),
      })
      .parse(ordinaryTool.parameters);
    expect(
      advertised.properties.extraction.properties.candidate.required,
    ).toContain("sourceReferences");
    const result = await importExtractedOrderTool(
      runId,
      () => undefined,
    ).execute(extraction, peer.api, BACKGROUND_CONTEXT);
    expect(result.structuredOutput).toMatchObject({ kind: "incomplete" });
    expect(peer.effects).toEqual([]);
    const { sourceReferences: _missing, ...withoutReferences } =
      extraction.extraction.candidate;
    const missingReference = await importExtractedOrderTool(
      runId,
      () => ordinaryMail,
    ).execute(
      {
        ...extraction,
        extraction: { ...extraction.extraction, candidate: withoutReferences },
      },
      peer.api,
      BACKGROUND_CONTEXT,
    );
    expect(missingReference.structuredOutput).toMatchObject({
      kind: "incomplete",
    });
    const wrongCounts = await importExtractedOrderTool(
      runId,
      () => ordinaryMail,
    ).execute(
      {
        ...extraction,
        extraction: {
          ...extraction.extraction,
          candidate: {
            ...extraction.extraction.candidate,
            sourceReferences: {
              ...extraction.extraction.candidate.sourceReferences,
              lines: [],
              payments: ["Total $12.00"],
            },
          },
        },
      },
      peer.api,
      BACKGROUND_CONTEXT,
    );
    expect(wrongCounts.structuredOutput).toMatchObject({
      kind: "incomplete",
      reason: expect.stringMatching(
        /lines.*expected 1.*received 0.*payments.*expected 0.*received 1/u,
      ),
    });
    expect(peer.effects).toEqual([]);
    for (const printedGrandTotal of ["Invented total $12.00", "  \n "]) {
      const inventedReference = await importExtractedOrderTool(
        runId,
        () => ordinaryMail,
      ).execute(
        {
          ...extraction,
          extraction: {
            ...extraction.extraction,
            candidate: {
              ...extraction.extraction.candidate,
              sourceReferences: {
                ...extraction.extraction.candidate.sourceReferences,
                printedGrandTotal,
              },
            },
          },
        },
        peer.api,
        BACKGROUND_CONTEXT,
      );
      expect(inventedReference.structuredOutput).toMatchObject({
        kind: "incomplete",
      });
      expect(mailAttemptOutcome(EXTRACT_ORDER_TOOL, inventedReference)).toBe(
        "refused",
      );
    }
    expect(peer.effects).toEqual([]);
  });
});

describe("Email work-item handoff", () => {
  it("hands the Run off to the next Email and keeps one copy of its claim", async () => {
    const next = {
      kind: "email",
      email: {
        mailboxId: "synthetic-mailbox",
        messageId: "synthetic-next",
        subject: "Synthetic next order",
      },
      read: { content: { bodyText: "Synthetic next body ".repeat(200) } },
    };
    const peer = writerPeer({ next });
    const result = await importExtractedOrderTool(
      runId,
      () => ordinaryMail,
    ).execute(extraction, peer.api, BACKGROUND_CONTEXT);
    const handoff = result.control?.handoff;
    expect(handoff && handoffWork(handoff)).toEqual(next);
    const compact = {
      kind: "commit_result",
      result: { items: [{ outcome: "created" }] },
      nextWork: {
        kind: "email",
        handoff: true,
        email: {
          mailboxId: "synthetic-mailbox",
          messageId: "synthetic-next",
          subject: "Synthetic next order",
        },
      },
    };
    expect(result.structuredOutput).toMatchObject(compact);
    expect(JSON.stringify(result.structuredOutput)).not.toContain(
      "Synthetic next body",
    );
    expect(JSON.stringify(result.output)).not.toContain("Synthetic next body");
    expect(mailAttemptOutcome(EXTRACT_ORDER_TOOL, result)).toBe("complete");
  });

  it("finishes without another model request when no Email remains", async () => {
    const result = await importExtractedOrderTool(
      runId,
      () => ordinaryMail,
    ).execute(extraction, writerPeer().api, BACKGROUND_CONTEXT);
    expect(result.control).toEqual({ terminate: true });
    expect(result.structuredOutput).toMatchObject({
      nextWork: { kind: "none" },
    });
  });
});
