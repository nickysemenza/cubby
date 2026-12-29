import {
  type AgentImportRunPurpose,
  INVESTIGATION_MAIL_ACQUIRE,
  PRIVATE_REPAIR_WRITES,
  PURCHASE_REPAIR_CONTEXT_ACTION,
  PURCHASE_REPAIR_RECEIPT_ACTION,
  PURCHASE_REPAIR_READ_TOOL,
  PURCHASE_REPAIR_WRITE_TOOL,
} from "@cubby/schemas/import-run-agent";
import {
  MAIL_READ_RESPONSE_MAX_BYTES,
  mailAttachmentOriginal,
  mailReadAgentText,
  mailResolveOut,
} from "@cubby/schemas/mailbox-research";
import {
  REPAIR_CONTEXT_MAX_BYTES,
  investigationMailAcquireResult,
  investigationReceiptCall,
  isReceiptImportTool,
  purchaseRepairContextMcpResult,
  repairContextRequest,
  repairReceiptResult,
  repairImageResult,
  repairImageText,
} from "@cubby/schemas/purchase-agent-services";
import {
  citedOrderCandidate,
  commitPurchaseImportInput,
  commitPurchaseImportOut,
  preparePurchaseImportInput,
  preparePurchaseImportOut,
  withStoredQuotes,
} from "@cubby/schemas/purchase-import";
import { shipmentEvidence } from "@cubby/schemas/shipment-evidence";
import { sha256Hex } from "@cubby/schemas/values/sha256";
import type { Context } from "@earendil-works/chord/context";
import type { JsonValue as MemoValue } from "@earendil-works/chord/json";
import type { JsonObject, JsonValue } from "@earendil-works/pi-ai";
import {
  defineExtension,
  defineTool,
  type Extension,
  type ToolExecutionApi,
  type ToolExecutionResult,
} from "@earendil-works/pi-durable";
import {
  Client,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import { z } from "zod";

import {
  BrowserInvestigationDoc,
  discardRefusedContinuation,
  recordSavedEvidence,
} from "./browser-tools";
import type { McpToolDefinition, RunServices } from "./environment";
import type { MailAttemptEvidence } from "./mail-attempts";
import {
  CLAIM_IMPORT_WORK_TOOL,
  CUBBY_MCP_TOOL_PREFIX,
  ScriptAdmission,
} from "./tool-protocol";
import {
  handedOffWork,
  mailContinuationControl,
  workItemHandoff,
  type AttachmentImages,
} from "./work-item-context";

// The transport needs a URL. No request leaves the Worker: `mcpFetch` hands
// it to Cubby's MCP handler in `PurchaseRunServices` with the run's bearer.
const MCP_PLACEHOLDER_URL = "https://cubby-mcp.invalid/mcp";
// Cubby's MCP handler serves only the modern era. A pin fails loudly instead
// of falling back to the `initialize` handshake the handler rejects.
const MCP_PROTOCOL_VERSION = "2026-07-28";
// `purchase_import_read.mail_read` sizes its compact text or raw HTML page under
// MAIL_READ_RESPONSE_MAX_BYTES; pi's default 50 KB head cap would cut a long
// order's last item lines and totals.
const EMAIL_READ_OUTPUT_LIMITS = {
  maxBytes: MAIL_READ_RESPONSE_MAX_BYTES,
  maxLines: 10_000,
};
// The MCP runner owns domain validation. This is the same object transport
// contract its structured successes expose, not a second entity schema.
const STRUCTURED_RESULT_SCHEMA = { type: "object", additionalProperties: true };
const STRUCTURED_READ_MAX_BYTES = 256 * 1024;

function structuredReadResult(
  result: ToolExecutionResult,
  value: unknown,
): ToolExecutionResult {
  if (result.isError) return result;
  const parsed = z.record(z.string(), z.json()).safeParse(value);
  const data = parsed.success
    ? parsed.data
    : { value: z.json().parse(value ?? null) };
  if (
    new TextEncoder().encode(JSON.stringify(data)).byteLength >
    STRUCTURED_READ_MAX_BYTES
  ) {
    const message =
      "Read result exceeds the programmatic byte limit. Request selected fields, compact records, or a smaller page.";
    return {
      output: [{ type: "text", text: message }],
      isError: true,
      diagnostics: [{ severity: "error", code: "read_output_limit", message }],
    };
  }
  return { ...result, structuredOutput: data };
}

/** The private Cubby MCP server's transport for one run. */
function cubbyMcpFetch(
  services: () => RunServices,
  model: () => string,
): typeof fetch {
  return (input, init) =>
    services().mcpFetch(new Request(input, init), model());
}

async function connectCubbyMcp(
  services: () => RunServices,
  model: () => string,
): Promise<Client> {
  const transport = new StreamableHTTPClientTransport(
    new URL(MCP_PLACEHOLDER_URL),
    { fetch: cubbyMcpFetch(services, model) },
  );
  const client = new Client(
    { name: "cubby-purchase-agent", version: "1.0.0" },
    { versionNegotiation: { mode: { pin: MCP_PROTOCOL_VERSION } } },
  );
  await client.connect(transport);
  return client;
}

const textBlock = z.object({ type: z.literal("text"), text: z.string() });
const imageBlock = z.object({
  type: z.literal("image"),
  data: z.string(),
  mimeType: z.string(),
});
const attachmentResult = z.looseObject({
  originalAttachment: mailAttachmentOriginal,
});
function attachmentMedia(value: unknown) {
  const photos = repairImageResult.safeParse(value);
  if (photos.success)
    return {
      attachments: photos.data.stagedPhotos,
      text: repairImageText(photos.data),
    };
  const mail = attachmentResult.safeParse(value);
  if (mail.success)
    return {
      attachments: [mail.data.originalAttachment],
      text: mailReadAgentText(mail.data),
    };
}

const callResult = z.object({
  content: z.array(z.unknown()).default([]),
  structuredContent: z.unknown().optional(),
  isError: z.boolean().optional(),
  _meta: z
    .object({
      "cubby/error": z
        .object({
          message: z.string(),
          code: z.string().optional(),
          reason: z.string().optional(),
          diagnostics: z.object({ stage: z.string().optional() }).optional(),
        })
        .optional(),
    })
    .optional(),
});

export type McpCallResult = z.infer<typeof callResult>;

/**
 * The MCP client gives up at 60s by default while the server keeps working, so a
 * long mail search reads as a failure and its Email can end unresolved.
 */
const TOOL_CALL_TIMEOUT_MS = 180_000;

/** One MCP client and validated invocation path per coordinator. */
export function runMcpClient(
  services: () => RunServices,
  model: () => string,
  purpose?: AgentImportRunPurpose,
  observeReceiptClaim?: (work: unknown) => boolean,
) {
  if (purpose === "purchase_repair") {
    return async (name: string, args: JsonObject, signal?: AbortSignal) => {
      const timeout = AbortSignal.timeout(TOOL_CALL_TIMEOUT_MS);
      const scope = signal ? AbortSignal.any([signal, timeout]) : timeout;
      scope.throwIfAborted();
      if (observeReceiptClaim && isReceiptImportTool(name)) {
        const execution = isJsonObject(args._runExecution)
          ? args._runExecution
          : {};
        const request = investigationReceiptCall.parse({
          kind: "call",
          tool: name,
          args,
          operationId: execution.operationId,
          generation: execution.generation,
        });
        return callResult.parse(
          await services().receiptWork(request, model(), scope),
        );
      }
      if (
        name !== PURCHASE_REPAIR_READ_TOOL &&
        !(
          name === PURCHASE_REPAIR_WRITE_TOOL &&
          (args.action === "describe" ||
            PRIVATE_REPAIR_WRITES.some((action) => action === args.action))
        )
      )
        throw new Error("Unknown private repair tool");
      const response = callResult.parse(
        await (name === PURCHASE_REPAIR_WRITE_TOOL
          ? services().writeRepair(args, model(), scope)
          : services().readRepair(args, model(), scope)),
      );
      if (
        !observeReceiptClaim ||
        response.isError ||
        name !== PURCHASE_REPAIR_WRITE_TOOL ||
        args.action !== INVESTIGATION_MAIL_ACQUIRE
      )
        return response;
      const retained = investigationMailAcquireResult.safeParse(
        response.structuredContent,
      ).data;
      if (retained?.status !== "import_pending") return response;
      const { generation } = z
        .object({ generation: z.string() })
        .parse(args._runExecution);
      const original = await services().receiptWork(
        { kind: "claim", generation },
        model(),
        scope,
      );
      if (observeReceiptClaim(original))
        return {
          content: [],
          structuredContent: {
            ...retained,
            status: "import_claimed",
            original,
            instructions: mailWriterInstructions(true),
          },
        };
      const settled = investigationMailAcquireResult.safeParse(original).data;
      return {
        content: [],
        structuredContent:
          settled && settled.status !== "import_pending"
            ? settled
            : {
                ...retained,
                status: "import_unresolved",
                reason: "The acquired original is unavailable to this repair.",
              },
      };
    };
  }
  let client: Promise<Client> | undefined;
  const connected = () => {
    client ??= connectCubbyMcp(services, model).catch((error) => {
      client = undefined;
      throw error;
    });
    return client;
  };
  return async (name: string, args: JsonObject, signal?: AbortSignal) =>
    callResult.parse(
      await (
        await connected()
      ).callTool(
        { name, arguments: args },
        { signal, timeout: TOOL_CALL_TIMEOUT_MS },
      ),
    );
}

/** The browser tools use the same scoped read as a Code Mode script. */
export async function loadPurchaseRepairMcpContext(
  invoke: ReturnType<typeof runMcpClient>,
  runId: string,
  generation: () => Promise<string | undefined>,
  signal?: AbortSignal,
  selection: z.input<typeof repairContextRequest> = {},
  inspection?: { api: ToolExecutionApi; context: Context },
) {
  const dispatch = await generation();
  const current = async () => dispatch;
  const result = await invoke(
    PURCHASE_REPAIR_READ_TOOL,
    await stampGeneration(
      {
        action: PURCHASE_REPAIR_CONTEXT_ACTION,
        input: repairContextRequest.parse(selection),
      },
      current,
      runId,
    ),
    signal,
  );
  if (result.isError) {
    if (inspection)
      await recordRepairRead(
        inspection.api,
        inspection.context,
        selection,
        undefined,
        cubbyToolResult(result),
      );
    throw new Error(
      result._meta?.["cubby/error"]?.message ?? "Repair context read refused.",
    );
  }
  const data = purchaseRepairContextMcpResult.parse(result.structuredContent);
  // Only seed a complete, single-order initial inspection. Larger investigations
  // select their own receipts through Code Mode. Never expand the MCP response.
  if (
    !selection.includeInitialPage ||
    data.initialPage ||
    data.nextSelection ||
    data.nextEvidence ||
    data.targetKind === "product"
  )
    return data;
  const order =
    data.purchase ??
    (data.vendorAccount?.totalPurchases === 1
      ? data.vendorAccount.purchases[0]
      : undefined);
  if (!order) return data;
  const emails = order.emails.filter((e) => e.receiptAvailable);
  if (!emails.length || emails.length > 4) return data;

  // A speculative read must not inherit the full tool deadline. Some transports
  // finish after cancellation, so also bound the wait for the entire batch.
  const timeout = AbortSignal.timeout(2000);
  const scope = signal ? AbortSignal.any([signal, timeout]) : timeout;
  scope.throwIfAborted();
  const stopped = new Promise<undefined>((resolve) => {
    scope.addEventListener("abort", () => resolve(undefined), { once: true });
  });
  const read = async (email: (typeof emails)[number]) => {
    const input = {
      purchaseShortcode: order.shortcode,
      emailShortcode: email.shortcode,
    };
    const args = await stampGeneration(
      { action: PURCHASE_REPAIR_RECEIPT_ACTION, input },
      current,
      runId,
    );
    const receipt = await invoke(PURCHASE_REPAIR_READ_TOOL, args, scope);
    if (receipt.isError) return;
    const parsed = repairReceiptResult.safeParse(receipt.structuredContent);
    if (
      parsed.success &&
      parsed.data.purchaseShortcode === input.purchaseShortcode &&
      parsed.data.emailShortcode === input.emailShortcode &&
      !parsed.data.truncated &&
      !parsed.data.continuation
    )
      return parsed.data;
  };
  const receipts = [];
  for (let i = 0; i < emails.length; i += 2) {
    const batch = await Promise.race([
      stopped,
      Promise.allSettled(emails.slice(i, i + 2).map(read)),
    ]);
    signal?.throwIfAborted();
    if (!batch || timeout.aborted) return data;
    for (const entry of batch) {
      if (entry.status !== "fulfilled" || !entry.value) return data;
      receipts.push(entry.value);
    }
    if (
      new TextEncoder().encode(JSON.stringify(receipts)).byteLength >
      16 * 1024
    )
      return data;
  }
  const initial = { ...data, receipts };
  return new TextEncoder().encode(JSON.stringify(initial)).byteLength <=
    REPAIR_CONTEXT_MAX_BYTES
    ? initial
    : data;
}
/** Exhaustion records a source gap through the same delegated writer as Pi. */
export async function settleMailAttemptLimit(input: {
  invoke: ReturnType<typeof runMcpClient>;
  runId: string;
  source: MailAttemptEvidence;
  generation: string;
}) {
  const parsed = await input.invoke("purchase_import", {
    action: "mail_resolve",
    input: {
      mailboxId: input.source.mailboxId,
      messageId: input.source.messageId,
      checksum: input.source.checksum,
      disposition: {
        kind: "unresolved",
        category: "attempt_limit",
        reason:
          "The bounded extraction and repair attempts could not establish a safe import. Retained evidence needs review.",
      },
    },
    _runExecution: {
      runId: input.runId,
      operationId: `attempt-limit:${await sha256Hex(JSON.stringify(input.source))}`,
      generation: input.generation,
    },
  });
  if (parsed.isError)
    return {
      kind: "refused" as const,
      diagnostic:
        parsed._meta?.["cubby/error"]?.message ?? "Mail settlement refused",
    };
  const resolved = mailResolveOut.parse(parsed.structuredContent);
  if (
    resolved.mailboxId !== input.source.mailboxId ||
    resolved.messageId !== input.source.messageId ||
    resolved.disposition !== "unresolved"
  )
    throw new Error(
      "Mail attempt-limit result did not confirm this source's unresolved outcome.",
    );
  return { kind: "settled" as const };
}

/**
 * `structured`: also expose the result as a script's value. `media: false`
 * leaves an attachment's bytes out of the output: a Code Mode script resolves
 * with the structured value only, so the image would be a dead multi-MiB copy
 * in the durable nested result. `media` as {@link AttachmentImages} holds the
 * bytes in memory and leaves only a placeholder in the durable result; the
 * coordinator's `beforeRequest` shows the image to the model.
 */
/** A Cubby MCP call result as the agent's tool output. */
export function cubbyToolResult(
  raw: unknown,
  structured = false,
  media: boolean | Pick<AttachmentImages, "hold"> = true,
): ToolExecutionResult {
  const parsed = callResult.parse(raw);
  // Only server metadata supplies retry codes. Email text is untrusted and
  // must never classify the outcome of a writer.
  const error = parsed.isError ? parsed._meta?.["cubby/error"] : undefined;
  const primaryCode = error
    ? error.diagnostics?.stage === "output"
      ? "RUN_OPERATION_OUTCOME_UNCERTAIN"
      : (error.reason ?? error.code ?? "UNKNOWN_ERROR")
    : undefined;
  const diagnostics: ToolExecutionResult["diagnostics"] =
    error && primaryCode
      ? [
          {
            severity: "error",
            message: error.message,
            code: `cubby:${primaryCode}`,
          },
          ...(error.code &&
          TRANSIENT_SERVER_CODES.has(error.code) &&
          error.code !== primaryCode
            ? [
                {
                  severity: "error" as const,
                  message: error.message,
                  code: `cubby:${error.code}`,
                },
              ]
            : []),
        ]
      : undefined;
  const content: NonNullable<ToolExecutionResult["output"]> = [];
  for (const block of parsed.content) {
    const text = textBlock.safeParse(block);
    if (text.success) content.push({ type: "text", text: text.data.text });
    const image = imageBlock.safeParse(block);
    if (image.success) content.push(image.data);
  }
  // Mail and private repair reads return an attachment’s bytes. The model receives
  // them as media rather than as base64 text.
  const payload = attachmentMedia(parsed.structuredContent);
  if (payload) {
    const { attachments, text } = payload;
    const output: NonNullable<ToolExecutionResult["output"]> = [
      { type: "text", text },
    ];
    if (media)
      for (const { dataBase64, mimeType } of attachments) {
        const image = { type: "image" as const, data: dataBase64, mimeType };
        output.push(media === true ? image : media.hold(image));
      }
    const result: ToolExecutionResult = {
      output,
      isError: parsed.isError === true,
      diagnostics,
    };
    return structured ? structuredReadResult(result, JSON.parse(text)) : result;
  }
  if (content.length === 0 && parsed.structuredContent !== undefined)
    content.push({
      type: "text",
      text: JSON.stringify(parsed.structuredContent),
    });
  const result: ToolExecutionResult = {
    output: content,
    isError: parsed.isError === true,
    diagnostics,
  };
  return structured
    ? structuredReadResult(result, parsed.structuredContent)
    : result;
}

type WriterResult = Pick<ToolExecutionResult, "isError" | "diagnostics">;

/**
 * The harness refused the call before any writer ran: invalid arguments, a
 * `beforeTool` block or an unknown tool. Such a call has no write outcome;
 * settling it as an uncertain commit left a pending attempt with no replayable
 * proposal, which blocked every later extraction of its Email until the
 * per-Email request limit (2026-11-11).
 */
function harnessRejected(result: WriterResult): boolean {
  return (
    result.diagnostics?.some(
      (item) =>
        item.code === "invalid_arguments" ||
        item.code === "blocked" ||
        item.code === "tool_unavailable",
    ) ?? false
  );
}

/** Only the MCP adapter emits this prefix; source text cannot supply a verdict. */
function hasWriterVerdict(result: WriterResult): boolean {
  return (
    result.diagnostics?.some((item) => item.code?.startsWith("cubby:")) ?? false
  );
}

const TRANSIENT_SERVER_CODES = new Set([
  "SERVICE_UNAVAILABLE",
  "TOO_MANY_REQUESTS",
  "TIMEOUT",
]);

const TRANSIENT_WRITER_CODES = new Set([
  "cubby:SERVICE_UNAVAILABLE",
  "cubby:TOO_MANY_REQUESTS",
  "cubby:TIMEOUT",
  "cubby:AI_GATEWAY_UNAVAILABLE",
  "cubby:DATABASE_CONNECTION_TIMEOUT",
  "cubby:DATABASE_STATEMENT_TIMEOUT",
  "cubby:DATABASE_WRITE_BUSY",
  "cubby:DATABASE_WRITE_BUDGET_EXCEEDED",
  "cubby:DATABASE_WRITE_OUTCOME_UNCERTAIN",
  "cubby:QUIET_HOURS_SESSION_UNAVAILABLE",
  "cubby:WRITE_COMMITTED_READBACK_FAILED",
  "cubby:MCP_TOOL_DEADLINE_EXCEEDED",
  "cubby:RUN_OPERATION_OUTCOME_UNCERTAIN",
]);

export function mailWriterOutcome({
  result,
  stage,
}: {
  result: WriterResult;
  stage: "prepare" | "commit";
}): "complete" | "exempt" | "invalid" | "pending" {
  if (!result.isError) return "complete";
  const reasons = result.diagnostics?.map((item) => item.code) ?? [];
  if (
    reasons.includes("cubby:PREPARE_RECEIPT_TOO_LARGE") ||
    reasons.includes("cubby:MAIL_SOURCE_HELD_BY_RUN")
  )
    return "exempt";
  const uncertain =
    !hasWriterVerdict(result) ||
    reasons.some(
      (code) => code !== undefined && TRANSIENT_WRITER_CODES.has(code),
    );
  // Preparation publishes no money. Transport and infrastructure failures do
  // not spend a semantic repair; an uncertain commit retains its exact replay.
  if (uncertain) return stage === "prepare" ? "exempt" : "pending";
  return "invalid";
}

/**
 * Classify one `purchase_import.prepare` result for durable attempt accounting.
 * A call that the harness, or the server's input format, refused never reached
 * a writer, so it releases only its own reservation.
 */
export function mailAttemptOutcome(
  result: WriterResult,
): "complete" | "exempt" | "invalid" | "pending" | "refused" {
  return harnessRejected(result) ||
    result.diagnostics?.some((item) => item.code === "cubby:INVALID_INPUT")
    ? "refused"
    : mailWriterOutcome({ result, stage: "prepare" });
}

// A single Mail preparation already fixes the order. Keep the canonical
// commit contract for explicit order IDs, nested writers and multi-order work.
const commitFields = commitPurchaseImportInput.shape;
const lineDecisions = z.strictObject({
  prepareOperationId: commitFields.prepareOperationId,
  defaultTrade: commitFields.defaultTrade,
  resolutions: z
    .array(
      commitFields.resolutions.element
        .partial({ stableOrderId: true })
        .strict(),
    )
    .max(500),
});

/** One stamped commit, as its attempt fences and replays it. */
const mailCommit = z.object({
  input: z.looseObject({ prepareOperationId: z.string() }),
  _runExecution: z.object({ operationId: z.string(), generation: z.string() }),
});
export type MailCommit = z.infer<typeof mailCommit>;
type PublishMail = (
  commit: MailCommit,
  write: () => Promise<McpCallResult>,
) => Promise<McpCallResult>;

// Discover the same source identity and writable fields checkPreparedSource
// accepts. The full member schema can exceed the harness result limit.
function mailPrepareSchema() {
  const order = preparePurchaseImportInput.shape.orders.element.shape;
  const [ready, review, unreadable] = order.extraction.options;
  // The writer needs a candidate even when an original is unreadable.
  const candidate = citedOrderCandidate
    .omit({ storedValueRefunds: true, allShipmentsDelivered: true })
    .partial({ sourceReferences: true })
    .extend({ shipments: z.array(shipmentEvidence).max(50).optional() });
  const fields = z.strictObject({
    source: order.source.extend({ kind: z.literal("mail_message") }).optional(),
    evidenceChecksum: order.evidenceChecksum.optional(),
    vendorId: order.vendorId,
    vendor: order.vendor.unwrap().pick({ name: true }).optional(),
    targetPurchaseId: order.targetPurchaseId,
    extraction: z.discriminatedUnion("status", [
      ready.omit({ browserReviewHold: true }).extend({ candidate }),
      review.omit({ browserReviewHold: true }).extend({
        candidate,
        reason: review.shape.reason.exclude(["browser_review_hold"]),
      }),
      unreadable.omit({ browserReviewHold: true }).extend({ candidate }),
    ]),
  });
  return z.toJSONSchema(
    z.strictObject({ orders: z.array(fields).min(1).max(50) }),
    {
      target: "draft-7",
      io: "input",
      reused: "ref",
      override({ jsonSchema }) {
        if (jsonSchema.properties) jsonSchema.additionalProperties = false;
        if (jsonSchema.format === "date") delete jsonSchema.format;
      },
    },
  );
}

/**
 * Cubby names a preparation's orders and lines from its operation. An identical
 * call replays its receipt, and a new operation id prepares the order afresh.
 */
async function assignOrderIds(args: JsonObject): Promise<JsonObject> {
  const { input, _runExecution: run } = args;
  if (!isJsonObject(input) || !Array.isArray(input.orders)) return args;
  if (!isJsonObject(run)) return args;
  const operation = await sha256Hex(String(run.operationId));
  const orders = input.orders.map((order, index) => {
    if (!isJsonObject(order)) return order;
    const candidate =
      isJsonObject(order.extraction) && order.extraction.candidate;
    const lines = isJsonObject(candidate) ? candidate.lines : undefined;
    const id = `mail:${operation}:${index + 1}`;
    return {
      stableOrderId: id,
      itemOperationId: id,
      extractionRevision: "mail-extraction@2",
      lineIds: Array.isArray(lines)
        ? lines.map((_, line) => `line-${line + 1}`)
        : [],
      ...order,
    };
  });
  return { ...args, input: { ...input, orders } };
}

/** Mail preparation takes each quote beside its row; the writer stores them apart. */
function storeMailQuotes(tool: string, args: JsonObject): JsonObject {
  const { input } = args;
  if (tool !== "purchase_import" || args.action !== "prepare") return args;
  if (!isJsonObject(input) || !Array.isArray(input.orders)) return args;
  const orders = input.orders.map((order) => {
    if (!isJsonObject(order) || !isJsonObject(order.extraction)) return order;
    const candidate = withStoredQuotes(order.extraction.candidate);
    if (!candidate) return order;
    return { ...order, extraction: { ...order.extraction, candidate } };
  });
  return { ...args, input: { ...input, orders } };
}

function mailCommitSchema() {
  return z.toJSONSchema(lineDecisions, {
    target: "draft-7",
    io: "input",
    override({ jsonSchema }) {
      // Only a member can assert a distinction against an existing Product.
      if (jsonSchema.properties) {
        jsonSchema.additionalProperties = false;
        delete jsonSchema.properties.distinctFrom;
      }
    },
  });
}

/** The forms of delegated Mail; MCP describes the member writers. */
const mailWriterForms = (repair = false) => ({
  prepare: {
    description:
      (repair
        ? "Prepare the one order from the acquired Email. "
        : "Prepare all orders from the claimed Email together. ") +
      "Cubby supplies the source, checksum, Run and every ID. " +
      (repair
        ? "Use the Vendor instructions in the claim. "
        : "Use the sender-proven Vendor only. ") +
      "Put a verbatim quote on every line (including tax and fees) and payment; only orderId, orderedAt and printedGrandTotal go in sourceReferences. Each quote is one contiguous Email excerpt: never add punctuation, skip lines or join sections. Returns each line's Product candidates, so look up no Products first.",
    inputSchema: mailPrepareSchema(),
  },
  commit: {
    description:
      "For one prepared Mail order, supply the preparation's operationId, a default trade for principal lines and one resolution for each line with requiresProductResolution, or resolutions [] when there is none. Cubby binds the order and Run. " +
      (repair
        ? "Use new explicitly for a clearly named material or tool on a principal line when no Product could match. Leave services, shipping and ambiguous goods without a Product. Report the verified target link from the commit. "
        : "Cubby claims the next Email after success. Only for multiple orders, add the matching stableOrderId to each resolution. ") +
      "Reuse a prepared candidate only when its mailCommitAccepts is true and the source identifies its exact variant without contradicting recorded facts. Leave ambiguous matches unresolved.",
    inputSchema: mailCommitSchema(),
  },
});

/** The Mail writer forms as instructions, so no Email spends a turn on them. */
export const mailWriterInstructions = (repair = false) =>
  [
    "## Writer input",
    `Call \`${CUBBY_MCP_TOOL_PREFIX}purchase_import\` with \`action\` and \`input\`. These are the complete import forms, so do not \`describe\` them.`,
    ...Object.entries(mailWriterForms(repair)).map(
      ([action, form]) =>
        `### ${action}\n\n${form.description}\n\n\`\`\`json\n${JSON.stringify(form.inputSchema)}\n\`\`\``,
    ),
  ].join("\n\n");

function describeMailWriters(response: McpCallResult) {
  const data = response.structuredContent;
  if (response.isError || !isJsonObject(data) || !Array.isArray(data.actions))
    return response;
  const forms = mailWriterForms();
  const actions = data.actions.map((action) => {
    if (!isJsonObject(action)) return action;
    if (action.action !== "prepare" && action.action !== "commit")
      return action;
    return { ...action, ...forms[action.action] };
  });
  // Rebuild both views so the model and the structured result agree.
  return { ...response, content: [], structuredContent: { ...data, actions } };
}

// Read only the keys needed for binding, without copying candidate payloads.
const prepared = preparePurchaseImportOut.shape;
const preparedOrder = prepared.orders.element.shape;
const receiptKeys = z.object({
  state: z.literal("completed"),
  kind: z.literal("prepare_purchase_import"),
  runId: prepared.runId,
  operationId: prepared.operationId,
  result: z.object({
    runId: prepared.runId,
    operationId: prepared.operationId,
    orders: z.array(
      z.object({
        stableOrderId: preparedOrder.stableOrderId,
        source: z.object({
          kind: z.literal("mail_message"),
          externalKey: z.string(),
          checksum: z.string(),
        }),
        lines: z.array(
          preparedOrder.lines.element.pick({
            stableLineId: true,
            requiresProductResolution: true,
          }),
        ),
      }),
    ),
  }),
});

// Zod emits the declared field order. Stamp that normalized request so a
// replay with different JSON key order keeps its original operation ID.
function compactCommit(tool: string, args: JsonObject) {
  if (tool !== "purchase_import" || args.action !== "commit") return;
  if (!isJsonObject(args.input)) return;
  const { _runExecution: nested, ...payload } = args.input;
  const input = lineDecisions.safeParse(payload).data;
  // Explicit order keys always go to the canonical writer, even for a mixed request.
  if (
    !input ||
    input.resolutions.some((row) => row.stableOrderId !== undefined)
  )
    return;
  const { action, input: _raw, ...rest } = args;
  // A preparation ID already names a different immutable operation. Treat
  // that exact echo as omitted, preserving every distinct commit retry ID.
  const envelope =
    args._runExecution === undefined ? nested : args._runExecution;
  if (
    isJsonObject(envelope) &&
    envelope.operationId === input.prepareOperationId
  )
    delete rest._runExecution;
  else if (envelope !== undefined) rest._runExecution = envelope;
  return { input, args: { action, input, ...rest } };
}

async function bindLineDecisions(
  invoke: ReturnType<typeof runMcpClient>,
  stamped: JsonObject,
  decisions: z.infer<typeof lineDecisions>,
  claimed: MailAttemptEvidence | undefined,
  signal?: AbortSignal,
) {
  const { prepareOperationId, resolutions } = decisions;
  if (!claimed)
    throw Error("Claim the Email before supplying Product decisions.");
  const execution = z
    .object({
      runId: z.string(),
      generation: z.string(),
      operationId: z.string(),
    })
    .parse(stamped._runExecution);
  const receipt = await invoke(
    "purchase_import_read",
    {
      action: "operation_status",
      input: {},
      _runExecution: { ...execution, operationId: prepareOperationId },
    },
    signal,
  );
  if (receipt.isError)
    return { refused: cubbyToolResult(receipt, false, false) };
  const keys = receiptKeys.safeParse(receipt.structuredContent);
  if (
    !keys.success ||
    keys.data.runId !== keys.data.result.runId ||
    keys.data.operationId !== prepareOperationId ||
    keys.data.result.operationId !== prepareOperationId
  )
    throw Error("Use one completed prepared Mail order from the current Run.");
  const [order, ...others] = keys.data.result.orders;
  // Without a decision to bind, several orders need no order ID.
  if (others.length && !resolutions.length) return { args: stamped };
  if (!order || others.length)
    throw Error("Use one completed prepared Mail order from the current Run.");
  if (
    order.source.externalKey !==
      `${claimed.provider ?? "gmail"}:${claimed.mailboxId}:${claimed.messageId}` ||
    order.source.checksum !== claimed.checksum
  )
    throw Error("Use the preparation for the current Email and checksum.");
  const required = new Set(
    order.lines
      .filter((l) => l.requiresProductResolution)
      .map((l) => l.stableLineId),
  );
  if (
    resolutions.some((r) => !required.delete(r.stableLineId)) ||
    required.size
  )
    throw Error(
      "Supply exactly one decision per required prepared line. Use the full commit form with stableOrderId for other lines.",
    );
  return {
    order: {
      runId: keys.data.runId,
      orderId: order.stableOrderId,
      operationId: execution.operationId,
    },
    args: {
      ...stamped,
      input: {
        ...decisions,
        resolutions: resolutions.map((r) => ({
          ...r,
          stableOrderId: order.stableOrderId,
        })),
      },
    },
  };
}

function confirmedPurchase(
  bound: { runId: string; operationId: string; orderId: string },
  content: unknown,
) {
  const commit = commitPurchaseImportOut.safeParse(content).data;
  if (
    !commit ||
    commit.runId !== bound.runId ||
    commit.operationId !== bound.operationId ||
    commit.items.length !== 1
  )
    return false;
  const [item] = commit.items;
  return (
    item?.stableOrderId === bound.orderId &&
    item.outcome !== "conflict" &&
    !!item.purchaseId
  );
}

async function continueMail(
  api: ToolExecutionApi,
  context: Context,
  result: ToolExecutionResult,
): Promise<ToolExecutionResult> {
  const next = await api.executeTool(CLAIM_IMPORT_WORK_TOOL, {}, context, {
    key: "next-work",
  });
  const nextWork = continuationOf(next);
  // A settled Email that claimed the next one hands the Run off to it;
  // the claim lives once, in pi's reset entry.
  const handoff = workItemHandoff(nextWork);
  return {
    ...result,
    output: [
      ...(result.output ?? []),
      {
        type: "text",
        text: JSON.stringify({
          kind: RESOLVE_CONTINUATION,
          nextWork: handoff ? handedOffWork(nextWork) : nextWork,
        }),
      },
    ],
    ...mailContinuationControl(nextWork, handoff),
  };
}

/** Fence a well-formed commit. The writer refuses any other by its input. */
function publishCommit(
  publish: PublishMail,
  stamped: JsonObject,
  write: () => Promise<McpCallResult>,
) {
  const commit = mailCommit.safeParse(stamped).data;
  return commit ? publish(commit, write) : write();
}

/** A stale preparation replays under its own ID, so its repeat needs another. */
async function withFreshPreparation(
  result: ToolExecutionResult,
  prepareOperationId: string,
): Promise<ToolExecutionResult> {
  if (
    !result.diagnostics?.some(
      ({ code }) => code === "cubby:PURCHASE_IMPORT_PREPARATION_STALE",
    )
  )
    return result;
  const readableId = `again:${prepareOperationId}`;
  const again = JSON.stringify({
    operationId:
      readableId.length <= 200
        ? readableId
        : `again:sha256:${await sha256Hex(prepareOperationId)}`,
  });
  const text = `Nothing was written. Send the same prepare call again with "_runExecution":${again}, then commit the new preparation. This spends no extraction attempt.`;
  return {
    ...result,
    output: [...(result.output ?? []), { type: "text", text }],
  };
}

async function commitMailLines(
  api: ToolExecutionApi,
  context: Context,
  invoke: ReturnType<typeof runMcpClient>,
  stamped: JsonObject,
  decisions: z.infer<typeof lineDecisions>,
  currentMail: () => MailAttemptEvidence | undefined,
  publish: PublishMail,
  continueAfterCommit: boolean,
) {
  // Claiming the next Email changes the current source before this parent
  // task completes. Resume its confirmed result without rebinding against
  // the next Email. A fresh task must still pass the live source check.
  const key = "mail-confirmed:" + (await sha256Hex(JSON.stringify(stamped)));
  const saved = continueAfterCommit
    ? await api.memo<{ receipt: MemoValue }>(key, context)
    : undefined;
  if (saved)
    return continueMail(api, context, cubbyToolResult(saved.receipt, true));
  const bound = await bindLineDecisions(
    invoke,
    stamped,
    decisions,
    currentMail(),
    context.abortSignal,
  );
  if (bound.refused) return bound.refused;
  const response = await publishCommit(publish, stamped, () =>
    invoke("purchase_import", bound.args, context.abortSignal),
  );
  const result = cubbyToolResult(response, true);
  if (
    !continueAfterCommit ||
    result.isError ||
    !bound.order ||
    !confirmedPurchase(bound.order, response.structuredContent)
  )
    return withFreshPreparation(result, decisions.prepareOperationId);
  const confirmed = await api.memo(
    key,
    {
      receipt: z.json().parse({
        content: response.content,
        structuredContent: response.structuredContent,
      }),
    },
    context,
  );
  return continueMail(api, context, cubbyToolResult(confirmed.receipt, true));
}

async function recordRepairRead(
  api: ToolExecutionApi,
  context: Context,
  request: unknown,
  data: unknown,
  result: ToolExecutionResult,
) {
  const selection = repairContextRequest.safeParse(request ?? {});
  const page = result.isError
    ? null
    : purchaseRepairContextMcpResult.safeParse(data);
  const drift =
    result.isError &&
    result.diagnostics?.find(
      (item) =>
        item.code === "cubby:REPAIR_ACCOUNT_CHANGED" ||
        item.code === "cubby:REPAIR_EVIDENCE_CHANGED",
    );
  if (selection.success && (page?.success || drift)) {
    const input = selection.data;
    await api.commit(async (tx) => {
      const doc = await tx.doc(BrowserInvestigationDoc, api.conversationId);
      if (page?.success) recordSavedEvidence(doc, page.data, input);
      else if (drift)
        discardRefusedContinuation(
          doc,
          input,
          drift.code === "cubby:REPAIR_ACCOUNT_CHANGED"
            ? "account"
            : "evidence",
        );
    }, context);
  }
}

const MAIL_CLASSIFICATION_WAKES_MS = [10_000, 20_000, 30_000];
const mailClassificationWake = z.object({
  recheck: z.number().int().nonnegative(),
  status: z.enum(["classification_pending", "import_pending"]).optional(),
});

async function prepareMcpCall(
  name: string,
  raw: unknown,
  api: ToolExecutionApi,
  context: Context,
  { privateRepair, runId }: { privateRepair: boolean; runId?: string },
) {
  // pi validated `raw` against the object schema above.
  if (!isJsonObject(raw))
    throw new Error(`${name} arguments must be an object`);
  // Only the initial inspection hook consumes the command receipt.
  // Scripts and model calls get saved facts without the host preload.
  if (
    name === PURCHASE_REPAIR_READ_TOOL &&
    raw.action === PURCHASE_REPAIR_CONTEXT_ACTION &&
    isJsonObject(raw.input) &&
    (raw.input.includeInitialPage === true || raw.input.scriptPage === true)
  )
    throw new Error(
      "Initial tab preload and script page sizing are reserved for the Run host.",
    );
  let args = raw;
  const task = await api.getTask(api.taskId, context);
  const script = task?.owner
    ? await api.snapshot(ScriptAdmission, task.owner, context)
    : undefined;
  if (script && (Date.now() >= script.deadline || script.stopped))
    throw new Error("Script admission expired");
  // The operation id is the lookup key here. A derived read id would
  // query a different receipt even when Pi supplied the correct one.
  if (
    name === "purchase_import_read" &&
    raw.action === "operation_status" &&
    runId
  ) {
    const input = isJsonObject(raw.input) ? raw.input : {};
    const { operationId, _runExecution, ...rest } = input;
    const ids = [
      operationId,
      ...[raw._runExecution, _runExecution].map((value) =>
        isJsonObject(value) ? value.operationId : undefined,
      ),
    ].filter((value) => value !== undefined);
    const [id] = ids;
    if (
      typeof id !== "string" ||
      !id.trim() ||
      ids.some((value) => value !== id)
    )
      throw new Error("Supply one original operationId for operation_status.");
    args = {
      ...raw,
      input: rest,
      _runExecution: { operationId: id },
    };
  } else if (script) {
    args = {
      ...raw,
      ...(name === PURCHASE_REPAIR_READ_TOOL &&
        raw.action === PURCHASE_REPAIR_CONTEXT_ACTION &&
        isJsonObject(raw.input) && {
          input: { ...raw.input, scriptPage: true },
        }),
      _runExecution: {
        operationId: `read:${await sha256Hex(String(api.taskId))}`,
      },
    };
  }
  const repairWrite = privateRepair && name === PURCHASE_REPAIR_WRITE_TOOL;
  const receipt =
    repairWrite &&
    raw.action === INVESTIGATION_MAIL_ACQUIRE &&
    isJsonObject(raw.input)
      ? raw.input
      : undefined;
  if (receipt && script)
    throw new Error("Receipt acquisition is unavailable in Code Mode.");
  if (receipt?.statusOnly !== undefined)
    throw new Error("Only the Run host can set statusOnly.");
  const wake =
    receipt && api.wake
      ? mailClassificationWake.parse(api.checkpoint)
      : undefined;
  // One receipt per tool call, so a resumed call replays. The writer's
  // own requestKey decides whether a new call is the same request.
  if (repairWrite && !script)
    args = {
      ...args,
      ...(receipt && wake && { input: { ...receipt, statusOnly: true } }),
      _runExecution: {
        operationId: `${receipt ? "receipt" : "itemize"}:${await sha256Hex(String(api.taskId))}`,
      },
    };
  return { args, script, receipt, wake };
}

async function pendingReceiptWake(
  response: z.output<typeof callResult>,
  wake: z.output<typeof mailClassificationWake> | undefined,
  api: ToolExecutionApi,
  context: Context,
) {
  if (response.isError) return;
  const status = investigationMailAcquireResult.safeParse(
    response.structuredContent,
  ).data?.status;
  if (status !== "classification_pending") return;
  const recheck =
    (wake && (wake.status ?? "classification_pending") === status
      ? wake.recheck
      : -1) + 1;
  const interval = MAIL_CLASSIFICATION_WAKES_MS[recheck];
  if (interval === undefined) return;
  await api.details(
    { label: "Waiting for the receipt to be classified" },
    context,
  );
  return {
    kind: "sleep" as const,
    until: api.now() + interval,
    checkpoint: { recheck, status },
  };
}

/**
 * Cubby MCP tools as pi tools named `mcp__cubby__<tool>`. Replay is safe:
 * import writers and `purchase_import.mail_resolve` carry the run's
 * `_runExecution` operation id and replay an identical effect.
 */
export function cubbyMcpExtension(
  tools: readonly McpToolDefinition[],
  invoke: ReturnType<typeof runMcpClient>,
  /** The dispatch generation of the request that issued this tool call. */
  generationFor?: (
    api: ToolExecutionApi,
    context: Context,
  ) => Promise<string | undefined>,
  runId?: string,
  structuredResults = false,
  initialTools: readonly string[] = [
    "run",
    "run_read",
    "purchase_import",
    "purchase_import_read",
    "shipments",
    "playbook",
  ],
  /** Where attachment media waits for the next request, outside durable results. */
  images?: Pick<AttachmentImages, "hold">,
  currentMail?: () => MailAttemptEvidence | undefined,
  /** Runs one Mail commit behind its attempt's fence (`mail-attempts.ts`). */
  publish: PublishMail = (_commit, write) => write(),
  privateRepair = false,
): Extension {
  // Mail reads its writer receipts even without a Worker Loader.
  const structured = (name: string) =>
    structuredResults || name === "purchase_import";
  return defineExtension({
    name: "cubby.mcp",
    ...(!privateRepair
      ? {
          namespace: {
            name: "cubby",
            description: "Scoped Cubby reads for this Run.",
          },
        }
      : {}),
    tools: tools.map((tool) =>
      defineTool({
        name: `${CUBBY_MCP_TOOL_PREFIX}${tool.name}`,
        ...(!initialTools.includes(tool.name)
          ? { deferred: true as const }
          : {}),
        description: tool.description,
        // MCP tool input schemas are always JSON-Schema objects.
        parameters: tool.inputSchema,
        replay: "safe",
        ...(structured(tool.name)
          ? { structuredOutputSchema: STRUCTURED_RESULT_SCHEMA }
          : {}),
        ...(tool.name === "purchase_import_read"
          ? { outputLimits: EMAIL_READ_OUTPUT_LIMITS }
          : tool.name === PURCHASE_REPAIR_READ_TOOL && privateRepair
            ? { outputLimits: { maxBytes: REPAIR_CONTEXT_MAX_BYTES } }
            : tool.name === PURCHASE_REPAIR_WRITE_TOOL &&
                privateRepair &&
                currentMail
              ? { outputLimits: { maxBytes: STRUCTURED_READ_MAX_BYTES } }
              : {}),
        execute: async (raw, api, context) => {
          const prepared = await prepareMcpCall(tool.name, raw, api, context, {
            privateRepair,
            runId,
          });
          let { args } = prepared;
          const { script, receipt, wake } = prepared;
          const receiptImport = privateRepair && isReceiptImportTool(tool.name);
          if (receiptImport && (script || !currentMail?.()))
            throw new Error(
              "Acquire the exact receipt before using its import operations.",
            );
          const mail = currentMail && !script;
          if (mail) args = storeMailQuotes(tool.name, args);
          const compact = mail ? compactCommit(tool.name, args) : undefined;
          const bound = await stampGeneration(
            compact?.args ?? args,
            () => generationFor?.(api, context),
            runId,
          );
          const mailWrite =
            mail && tool.name === "purchase_import" ? args.action : undefined;
          const stamped =
            mailWrite === "prepare" ? await assignOrderIds(bound) : bound;
          const mcpStartMs = Date.now();
          if (compact && currentMail && runId)
            return commitMailLines(
              api,
              context,
              invoke,
              stamped,
              compact.input,
              currentMail,
              publish,
              !privateRepair,
            );
          const write = () => invoke(tool.name, stamped, context.abortSignal);
          const response = await (mailWrite === "commit"
            ? publishCommit(publish, stamped, write)
            : write());
          const mcpEndMs = Date.now();
          if (receipt) {
            const sleep = await pendingReceiptWake(
              response,
              wake,
              api,
              context,
            );
            if (sleep) return sleep;
          }
          const result = cubbyToolResult(
            mailWrite === "describe" ? describeMailWriters(response) : response,
            structured(tool.name),
            script ? false : (images ?? true),
          );
          if (
            tool.name === "purchase_import" &&
            args.action === "prepare" &&
            result.diagnostics?.some(
              (item) => item.code === "read_output_limit",
            )
          ) {
            const message =
              "The prepared order exceeds the receipt size limit. Preserve the original for review and do not repeat this preparation.";
            return {
              isError: true,
              output: [{ type: "text", text: message }],
              diagnostics: [
                {
                  severity: "error",
                  code: "cubby:PREPARE_RECEIPT_TOO_LARGE",
                  message,
                },
              ],
            };
          }
          if (
            tool.name === PURCHASE_REPAIR_READ_TOOL &&
            args.action === PURCHASE_REPAIR_CONTEXT_ACTION
          ) {
            await recordRepairRead(
              api,
              context,
              args.input,
              response.structuredContent,
              result,
            );
          }
          if (script) return { ...result, details: { mcpStartMs, mcpEndMs } };
          // A settled Mail source continues with the next durable claim, as a
          // commit does, instead of a claim-only model turn.
          if (!runId || result.isError || tool.name !== "purchase_import")
            return result;
          if (args.action !== "mail_resolve") return result;
          return continueMail(api, context, result);
        },
      }),
    ),
  });
}

/** The tool-result part that carries a resolved Email's next work item. */
const RESOLVE_CONTINUATION = "resolve_result";

/** The nested claim's result, or a request to claim again when unreadable. */
function continuationOf(next: {
  isError?: boolean;
  structuredOutput?: unknown;
}): JsonValue {
  const retry = { kind: "retry" };
  if (next.isError) return retry;
  try {
    const value =
      typeof next.structuredOutput === "string"
        ? JSON.parse(next.structuredOutput)
        : next.structuredOutput;
    return z.json().safeParse(value).data ?? retry;
  } catch {
    // SILENT: an unreadable continuation asks for a new claim.
    return retry;
  }
}

/**
 * Overwrite any model-written `_runExecution.generation` with the host's own
 * record of the issuing request's generation; the bearer minted for the call
 * signs it, and the server fences superseded generations by it. A model that
 * also names its Run's public `run` code beside `runId` is dropped to `runId`.
 * Mail supplies the immutable delegated Run here instead of asking the model
 * to repeat it. Email/checksum and operation ids stay in the saved arguments.
 */
export async function stampGeneration(
  args: JsonObject,
  generation: () => Promise<string | undefined> | undefined,
  runId?: string,
): Promise<JsonObject> {
  const nested = runId && isJsonObject(args.input) ? args.input : undefined;
  const claimedEnvelope =
    args._runExecution === undefined
      ? nested?._runExecution
      : args._runExecution;
  // A Mail resolve the model sent without an operation id gets one from its
  // exact request, so a retry replays and a changed request is a new one.
  const envelope =
    claimedEnvelope === undefined && runId && args.action !== "describe"
      ? {
          operationId: `${args.action === "mail_resolve" ? "mail-resolve" : "mcp"}:${await sha256Hex(JSON.stringify(args))}`,
        }
      : claimedEnvelope;
  if (!isJsonObject(envelope)) return args;
  const { generation: _claimed, ...claimed } = envelope;
  const { run: _publicRun, ...withoutRun } = claimed;
  const rest = runId
    ? { ...withoutRun, runId }
    : claimed.runId === undefined
      ? claimed
      : withoutRun;
  const payload = nested ?? args;
  const items = args.action === "commands" ? payload.commands : payload.items;
  // Batch items have their own replay receipts. Derive their keys from the
  // host's operation, including the frozen script identity for nested calls.
  const itemIds =
    runId &&
    Array.isArray(items) &&
    items.length > 0 &&
    items.length <= 50 &&
    rest.itemOperationIds === undefined &&
    typeof rest.operationId === "string"
      ? await Promise.all(
          items.map((_, index) =>
            sha256Hex(JSON.stringify([rest.operationId, index])),
          ),
        )
      : undefined;
  // The writer takes item identities from orders. Drop only redundant
  // metadata. A nonempty distinct decision must still reach scope validation.
  const input = nested ? { ...nested } : undefined;
  if (input && isJsonObject(input._runExecution)) delete input._runExecution;
  if (input && args.action === "prepare" && Array.isArray(input.orders)) {
    delete rest.itemOperationIds;
    if (
      Array.isArray(input.distinctFromPurchases) &&
      !input.distinctFromPurchases.length
    )
      delete input.distinctFromPurchases;
  }
  const stamped = await generation();
  if (runId && !stamped)
    throw new Error("Tool call has no issuing Run generation.");
  return {
    ...args,
    ...(input ? { input } : {}),
    _runExecution: {
      ...rest,
      ...(stamped ? { generation: stamped } : {}),
      ...(itemIds ? { itemOperationIds: itemIds } : {}),
    },
  };
}

const isJsonObject = (value: unknown): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);
