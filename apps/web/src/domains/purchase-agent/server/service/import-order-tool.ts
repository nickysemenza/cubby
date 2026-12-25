import {
  extractedMailOrderInput,
  extractedMailOrderParameters,
  extractionSourceDigestFields,
} from "@cubby/schemas/extracted-order";
import { EXTRACT_ORDER_TOOL } from "@cubby/schemas/import-run-agent";
import { MAIL_READ_RESPONSE_MAX_BYTES } from "@cubby/schemas/mailbox-research";
import {
  commitPurchaseImportInput,
  commitPurchaseImportOut,
  preparePurchaseImportInput,
  preparePurchaseImportOut,
} from "@cubby/schemas/purchase-import";
import { sha256Hex } from "@cubby/schemas/values/sha256";
import { type ToolCall, validateToolArguments } from "@earendil-works/pi-ai";
import {
  defineTool,
  type NestedToolExecutionResult,
  type ToolExecutionResult,
} from "@earendil-works/pi-durable";
import { z } from "zod";

import { orderCitationError } from "~/lib/evidence-text";

import { hasWriterVerdict, mailWriterOutcome } from "./cubby-mcp";
import type { MailAttemptEvidence } from "./mail-attempts";
import { CLAIM_IMPORT_WORK_TOOL } from "./tool-protocol";
import {
  handedOffWork,
  mailContinuationControl,
  workItemHandoff,
} from "./work-item-context";

// Pi commits by the preparation's operationId. It once sent the order's own ID
// instead, so the result leaves that one out.
const shownPreparation = preparePurchaseImportOut.extend({
  orders: z.array(
    preparePurchaseImportOut.shape.orders.element.omit({
      itemOperationId: true,
    }),
  ),
});
const output = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("commit_result"),
    result: commitPurchaseImportOut,
    nextWork: z.json().optional(),
  }),
  z.object({
    kind: z.literal("needs_resolution"),
    preparation: shownPreparation,
  }),
  z.object({ kind: z.literal("incomplete"), reason: z.string() }),
  z.object({
    kind: z.literal("writer_refusal"),
    stage: z.enum(["prepare", "commit"]),
    operationId: z.string(),
    diagnostic: z.string(),
  }),
  z.object({
    kind: z.literal("operation_error"),
    stage: z.enum(["prepare", "commit"]),
    operationId: z.string(),
    diagnostic: z.string(),
  }),
]);

function nestedValue<S extends z.ZodType>(
  result: NestedToolExecutionResult,
  schema: S,
) {
  if (typeof result.structuredOutput !== "string")
    return schema.safeParse(result.structuredOutput);
  try {
    return schema.safeParse(JSON.parse(result.structuredOutput));
  } catch {
    return schema.safeParse(undefined);
  }
}

// The claim returns the persisted proposal for exact replay. Pi validates
// model calls before admission, so move only complete, unambiguous lists
// back onto their rows here. Leave the original untouched for retries.
const retainedRows = z.array(z.looseObject({ quote: z.never().optional() }));
const retainedCall = z.looseObject({
  extraction: z.looseObject({
    candidate: z.looseObject({
      sourceReferences: z.looseObject({
        lines: z.array(z.string()),
        payments: z.array(z.string()),
      }),
      lines: retainedRows,
      payments: retainedRows,
    }),
  }),
});
function prepareMailArguments(raw: unknown) {
  const call = retainedCall.safeParse(raw).data;
  if (!call) return raw;
  const { extraction } = call;
  const { candidate } = extraction;
  const { lines, payments, ...sourceReferences } = candidate.sourceReferences;
  if (
    lines.length !== candidate.lines.length ||
    payments.length !== candidate.payments.length
  )
    throw new Error("Supply one quote per retained line and payment.");
  return {
    ...call,
    extraction: {
      ...extraction,
      candidate: {
        ...candidate,
        sourceReferences,
        lines: candidate.lines.map((line, i) => ({ ...line, quote: lines[i] })),
        payments: candidate.payments.map((payment, i) => ({
          ...payment,
          quote: payments[i],
        })),
      },
    },
  };
}

const { $schema: _inputDialect, ...parameters } = z.toJSONSchema(
  // The Run host adds the claimed Email as `source` before the call runs.
  extractedMailOrderParameters.omit({ source: true }),
  { target: "draft-7", io: "input" },
);
/**
 * An extraction with the arguments Pi runs it with. Pi repairs a call before it
 * runs, such as a number sent as text, but the response and result hooks see
 * what the model wrote. One call must have one identity in all three.
 */
export function repairedExtraction<
  C extends Pick<ToolCall, "id" | "name" | "arguments">,
>(call: C): C {
  if (call.name !== EXTRACT_ORDER_TOOL) return call;
  try {
    const args = z
      .record(z.string(), z.unknown())
      .parse(prepareMailArguments(call.arguments));
    const tool = { name: call.name, description: "", parameters };
    return {
      ...call,
      arguments: validateToolArguments(tool, {
        ...call,
        type: "toolCall",
        arguments: args,
      }),
    };
  } catch {
    // SILENT: Pi refuses this call itself, with the reason.
    return call;
  }
}

/** Pi supplies source facts once. Cubby assigns IDs and prepares and publishes the order. */
export function importExtractedOrderTool(
  runId: string,
  ordinaryEvidence: () => (MailAttemptEvidence & { text: string }) | undefined,
) {
  const { $schema: _outputDialect, ...resultSchema } = z.toJSONSchema(output, {
    target: "draft-7",
  });
  return defineTool({
    name: EXTRACT_ORDER_TOOL,
    description:
      "Import the claimed ordinary order Email in one call. Cubby supplies its source. Provide the exact extraction, candidate.sourceReferences (each string one verbatim contiguous Email substring — line breaks/whitespace are normalized, so never add ':', ',' or ';', skip intervening lines, or join separate sections), and products in line order. Put a verbatim quote on every line (including tax and fees) and payment. Only orderId, orderedAt and printedGrandTotal go in sourceReferences. Omit products only to defer decisions to preparation. Never assert distinctFrom. Cubby generates stable operation/line IDs and uses its normal prepare/commit writers. A ready extraction books priced item lines. A USD confirmation that prints its total and item names but no item prices is needs_review with reason unpriced_itemization and null line amounts: Cubby books the printed total as one aggregate Expense beside unpriced item lines, with no review finding; never price an item from the total. A USD confirmation whose priced items add up to less than its final printed total, with nothing explaining the rest, is needs_review with reason open_total: include its order number and every printed price, and leave orderedAt null when no order date is printed, and Cubby books the printed total alone until the items can be read. Never use open_total for an estimated total. Other incomplete evidence stays incomplete. A needs_resolution result spends one extraction attempt. Call mcp__cubby__purchase_import action commit with input {prepareOperationId: preparation.operationId, defaultTrade, resolutions: [{stableLineId, resolution}]}. Include exactly the lines requiring resolution. Omit stableOrderId and _runExecution. Cubby binds the receipt and advances after success. Never repeat extraction for those decisions. On writer_refusal, change the refused extraction or Product decision; do not resubmit identical input. A commit refusal can reuse its preparation with a repaired Product decision. If the preparation receipt exceeds the size limit, retain the original for review without retrying it. For other operation_error results at prepare, no money was written: retry identical input. At commit the outcome is unknown: replay identical input to recover its durable result before changing it.",
    parameters,
    prepareArguments: prepareMailArguments,
    structuredOutputSchema: resultSchema,
    replay: "safe",
    outputLimits: {
      maxBytes: MAIL_READ_RESPONSE_MAX_BYTES * 2,
      maxLines: 10_000,
    },
    // `again` marks the one new preparation after a stale one, for its own IDs.
    execute: async function importOrder(
      raw,
      api,
      context,
      again = "",
    ): Promise<ToolExecutionResult> {
      const finish = (
        value: z.infer<typeof output>,
        diagnostics?: NestedToolExecutionResult["diagnostics"],
      ) => {
        // A committed order that claimed its next Email hands the Run off to
        // it: the claim lives once, in pi's reset entry, and this result
        // (text and programs' copy alike) keeps only which Email that was.
        const nextWork =
          value.kind === "commit_result" ? value.nextWork : undefined;
        const handoff = workItemHandoff(nextWork);
        const kept =
          handoff && value.kind === "commit_result"
            ? { ...value, nextWork: handedOffWork(nextWork) }
            : value;
        return {
          output: [{ type: "text" as const, text: JSON.stringify(kept) }],
          structuredOutput: z.json().parse(kept),
          isError:
            value.kind === "operation_error" || value.kind === "writer_refusal",
          diagnostics,
          ...mailContinuationControl(nextWork, handoff),
        };
      };
      const parsed = extractedMailOrderInput.safeParse(raw);
      if (!parsed.success) {
        // A union failure includes both wire formats. Show the model the
        // failing field in the format it was asked to submit.
        const issue =
          extractedMailOrderParameters.safeParse(raw).error ?? parsed.error;
        return finish({
          kind: "incomplete",
          reason: issue.issues
            .map(({ path, message }) => `${path.join(".")}: ${message}`)
            .join("\n"),
        });
      }
      const args = parsed.data;
      const claimed = ordinaryEvidence();
      if (
        !claimed ||
        claimed.mailboxId !== args.source.mailboxId ||
        claimed.messageId !== args.source.messageId ||
        claimed.checksum !== args.source.checksum
      )
        return finish({
          kind: "incomplete",
          reason:
            "The ordinary path requires the current admitted Email's complete, untruncated, attachment-free evidence. Use the exception flow for incomplete pages, attachments or other originals.",
        });
      // A printed total with unpriced items, or above its priced items, imports
      // through the aggregate writer; any other incomplete extraction stays an
      // evidence gap.
      if (
        args.extraction.status === "unreadable" ||
        (args.extraction.status === "needs_review" &&
          args.extraction.reason !== "unpriced_itemization" &&
          args.extraction.reason !== "open_total")
      )
        return finish({
          kind: "incomplete",
          reason:
            "Resolve the Email with its precise evidence gap; incomplete extraction does not establish priced itemization, a printed total with unpriced items, or a final total above its priced items (open_total).",
        });
      const candidate = args.extraction.candidate;
      const issue = orderCitationError(candidate, claimed.text, "inline");
      if (issue) return finish({ kind: "incomplete", reason: issue });
      // Writer operation IDs belong to this Run; canonical source identity
      // preserves earlier effects when identical facts replay in a successor.
      const digest = await sha256Hex(
        JSON.stringify({
          runId,
          ...extractionSourceDigestFields(args.source),
          vendorId: args.vendorId,
          vendor: args.vendor,
          targetPurchaseId: args.targetPurchaseId,
          distinctFromPurchases: args.distinctFromPurchases,
          extraction: args.extraction,
        }),
      );
      const identity = digest + again;
      const stableOrderId = `mail:${identity}`;
      const lineIds = candidate.lines.map((_, index) => `line-${index + 1}`);
      const mailProvider = claimed.provider ?? "gmail";
      const preparation = preparePurchaseImportInput.parse({
        _runExecution: { runId, operationId: `extract:${identity}:prepare` },
        orders: [
          {
            vendorId: args.vendorId,
            vendor: args.vendor,
            targetPurchaseId: args.targetPurchaseId,
            distinctFromPurchases: args.distinctFromPurchases,
            stableOrderId,
            itemOperationId: `extract:${identity}:item`,
            source: {
              kind: "mail_message",
              externalKey: `${mailProvider}:${args.source.mailboxId}:${args.source.messageId}`,
              checksum: args.source.checksum,
            },
            evidenceChecksum: args.source.checksum,
            extractionRevision: "mail-extraction@2",
            extraction: args.extraction,
            lineIds,
            primaryDocumentImageId: null,
            screenshotImageId: null,
          },
        ],
      });
      const { _runExecution, ...prepareInput } = preparation;
      const prepareJson = JSON.stringify({
        action: "prepare",
        input: prepareInput,
        _runExecution,
      });
      const prepareArguments = z
        .record(z.string(), z.json())
        .parse(JSON.parse(prepareJson));
      let preparedResult = await api.executeTool(
        "mcp__cubby__purchase_import",
        prepareArguments,
        context,
        { key: `prepare${again}` },
      );
      let prepared = nestedValue(preparedResult, preparePurchaseImportOut);
      if (
        (preparedResult.isError && !hasWriterVerdict(preparedResult)) ||
        (!preparedResult.isError && !prepared.success)
      ) {
        preparedResult = await api.executeTool(
          "mcp__cubby__purchase_import",
          prepareArguments,
          context,
          { key: `prepare-receipt-recovery${again}` },
        );
        prepared = nestedValue(preparedResult, preparePurchaseImportOut);
      }
      if (preparedResult.isError || !prepared.success)
        return finish(
          {
            kind:
              mailWriterOutcome({
                result: preparedResult,
                stage: "prepare",
              }) === "exempt"
                ? "operation_error"
                : "writer_refusal",
            stage: "prepare",
            operationId: _runExecution.operationId,
            diagnostic: (
              JSON.stringify(
                preparedResult.structuredOutput ?? preparedResult.diagnostics,
              ) ?? "No preparation verdict"
            ).slice(0, 8_000),
          },
          preparedResult.diagnostics,
        );
      const resolutions = prepared.data.orders.flatMap((order) =>
        order.lines.flatMap((line) => {
          if (!line.requiresProductResolution) return [];
          const position = lineIds.indexOf(line.stableLineId);
          const resolution = args.products[position];
          // Show the prepared variants before creating a duplicate or
          // accepting an unresolved link. Pi can still defer at commit.
          if (
            line.candidates.length > 0 &&
            (resolution?.kind === "new" || resolution?.kind === "unresolved")
          )
            return [];
          return resolution
            ? [
                {
                  stableOrderId: order.stableOrderId,
                  stableLineId: line.stableLineId,
                  resolution,
                },
              ]
            : [];
        }),
      );
      if (
        resolutions.length !==
        prepared.data.orders.flatMap((order) =>
          order.lines.filter((line) => line.requiresProductResolution),
        ).length
      )
        return finish({
          kind: "needs_resolution",
          preparation: shownPreparation.parse(prepared.data),
        });
      const defaults = {
        defaultTrade: args.defaultTrade,
        defaultProjectId: args.defaultProjectId,
        defaultOutingId: args.defaultOutingId,
      };
      const commitId = `extract:${await sha256Hex(JSON.stringify({ prepare: prepared.data.operationId, resolutions, ...defaults }))}:commit`;
      const commit = commitPurchaseImportInput.parse({
        _runExecution: { runId, operationId: commitId },
        prepareOperationId: prepared.data.operationId,
        resolutions,
        ...defaults,
      });
      const { _runExecution: commitExecution, ...commitInput } = commit;
      const commitJson = JSON.stringify({
        action: "commit",
        input: commitInput,
        _runExecution: commitExecution,
      });
      const commitArguments = z
        .record(z.string(), z.json())
        .parse(JSON.parse(commitJson));
      let committedResult = await api.executeTool(
        "mcp__cubby__purchase_import",
        commitArguments,
        context,
        { key: `commit${again}` },
      );
      let committed = nestedValue(committedResult, commitPurchaseImportOut);
      if (
        (committedResult.isError &&
          mailWriterOutcome({ result: committedResult, stage: "commit" }) ===
            "pending" &&
          !committedResult.diagnostics?.some(
            (item) => item.code === "cubby:RUN_OPERATION_OUTCOME_UNCERTAIN",
          )) ||
        (!committedResult.isError && !committed.success)
      ) {
        committedResult = await api.executeTool(
          "mcp__cubby__purchase_import",
          commitArguments,
          context,
          { key: `commit-receipt-recovery${again}` },
        );
        committed = nestedValue(committedResult, commitPurchaseImportOut);
      }
      if (
        !again &&
        committedResult.diagnostics?.some(
          ({ code }) => code === "cubby:PURCHASE_IMPORT_PREPARATION_STALE",
        )
      )
        return importOrder(raw, api, context, ":again");
      if (committedResult.isError || !committed.success)
        return finish(
          {
            kind:
              !committedResult.isError ||
              mailWriterOutcome({
                result: committedResult,
                stage: "commit",
              }) === "pending"
                ? "operation_error"
                : "writer_refusal",
            stage: "commit",
            operationId: commitId,
            diagnostic: (
              (mailWriterOutcome({
                result: committedResult,
                stage: "commit",
              }) === "invalid"
                ? "Repair the refused extraction or Product decision. Do not resubmit identical input: the retained failed operation will report uncertain. "
                : "") +
              (JSON.stringify(
                committedResult.structuredOutput ?? committedResult.diagnostics,
              ) ?? "No commit verdict")
            ).slice(0, 8_000),
          },
          committedResult.diagnostics,
        );
      // Conflicts retain the current evidence and its recovery context. Only a
      // known publication advances to the next source; the nested claim keeps
      // that continuation durable without another coordination model turn.
      if (committed.data.items.some((item) => item.outcome === "conflict"))
        return finish({ kind: "commit_result", result: committed.data });
      const next = await api.executeTool(CLAIM_IMPORT_WORK_TOOL, {}, context, {
        key: "next-work",
      });
      const nextWork = nestedValue(next, z.json());
      return finish({
        kind: "commit_result",
        result: committed.data,
        nextWork:
          !next.isError && nextWork.success
            ? nextWork.data
            : {
                kind: "retry",
                reason:
                  "The order committed, but continuation was interrupted. Claim the next Email; do not prepare this order again.",
              },
      });
    },
  });
}
