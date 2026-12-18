import { buildActorContext } from "@cubby/schemas/context";
import type { UserId } from "@cubby/schemas/identifiers";
import type {
  MessageIntakeDomain,
  MessageIntakeEntityRef,
  MessageIntakeParserStage,
  RetryMessageIntakeOut,
} from "@cubby/schemas/message-intake";
import { getErrorMessage } from "@cubby/schemas/values/error-utils";

import {
  importToastReceipt,
  type ToastReceiptDeps,
} from "~/domains/message-intake/server/operations/toast-receipt-handler";
import {
  readReceipt,
  updateReceipt,
  type MessageIntakeReceiptRow,
} from "~/domains/message-intake/server/repo/receipt-queries";
import {
  classifyMessage,
  hasDeliveryCue,
} from "~/domains/message-intake/server/repo/safety-filter";
import { parseSmsShipment } from "~/domains/message-intake/server/repo/sms-shipment-parser";
import {
  extractSmsShipmentWithLlm,
  type MessageIntakeExtractors,
} from "~/domains/message-intake/server/service/llm-extractors";
import {
  recordSmsShipment,
  type HandlerOutcome,
  type ShipmentHandlerDeps,
} from "~/domains/message-intake/server/service/shipment-handler";
import type { Database } from "~/server/db";
import { createAppError } from "~/server/errors/app-error";
import { createLogger } from "~/server/observability/log";
import { enqueueBackgroundJob } from "~/server/worker/background-jobs";

const log = createLogger("message-intake");

export type MessageIntakeDeps = ShipmentHandlerDeps &
  ToastReceiptDeps & {
    extractors?: MessageIntakeExtractors;
    now?: () => Date;
  };

/**
 * Settle a receipt with its outcome. The body is cleared from
 * `pendingContent`; only an unmatched or failed domain text keeps a snippet
 * for review, and an ignored text keeps none.
 */
export async function settleReceipt(
  db: Database,
  receipt: Pick<MessageIntakeReceiptRow, "id">,
  content: string,
  outcome: HandlerOutcome,
  stage: {
    domain: MessageIntakeDomain | null;
    parserStage: MessageIntakeParserStage | null;
  },
  now = new Date(),
) {
  const entityRefs: MessageIntakeEntityRef[] =
    outcome.status === "recorded"
      ? outcome.entityRefs
      : outcome.status === "unmatched"
        ? outcome.candidates
        : [];
  const keepsSnippet =
    stage.domain !== null &&
    (outcome.status === "unmatched" || outcome.status === "failed");
  return updateReceipt(db, receipt.id, {
    status: outcome.status,
    domain: stage.domain,
    parserStage: stage.parserStage,
    entityRefsJson: entityRefs,
    summary: outcome.summary,
    error: outcome.status === "failed" ? outcome.error : null,
    pendingContent: null,
    retainedSnippet: keepsSnippet ? content : null,
    completedAt: now,
  });
}

/** Read a shipment text the deterministic parser missed, through the verified model. */
async function shipmentByModel(
  db: Database,
  receipt: MessageIntakeReceiptRow,
  content: string,
  deps: MessageIntakeDeps,
  now: Date,
): Promise<HandlerOutcome> {
  if (!hasDeliveryCue(content))
    return { status: "ignored", summary: "No delivery wording to read." };
  // SAFETY: the receipt row stores the authenticated member's user id, written by imports.ingestMessage.
  const actor = buildActorContext(receipt.userId as UserId, "system");
  const reading = await extractSmsShipmentWithLlm(
    db,
    actor,
    { content, receivedAt: receipt.receivedAt.toISOString() },
    deps.extractors,
  );
  if (reading.outcome === "ignored")
    return { status: "ignored", summary: reading.detail };
  if (reading.outcome === "rejected")
    return {
      status: "failed",
      error: reading.detail,
      summary: "Model reading did not match the message.",
    };
  return recordSmsShipment(
    db,
    {
      userId: receipt.userId,
      externalKey: receipt.externalKey,
      sender: receipt.sender,
      receivedAt: receipt.receivedAt.toISOString(),
      content,
    },
    reading.parse,
    deps,
    now,
  );
}

/**
 * The `message_intake_process` worker: one queued receipt through its domain
 * handler. Only the receipt id rides the queue; the body is read from the
 * receipt and cleared once it settles. A settled receipt is never re-run.
 */
export async function processMessageIntakeJob(
  db: Database,
  receiptId: string,
  deps: MessageIntakeDeps = {},
): Promise<MessageIntakeReceiptRow | null> {
  const receipt = await readReceipt(db, receiptId);
  if (!receipt || receipt.status !== "queued" || !receipt.pendingContent)
    return receipt;
  const content = receipt.pendingContent;
  const now = deps.now?.() ?? new Date();
  const kind = classifyMessage(content).kind;
  const prepareSettlement = async (): Promise<
    [Parameters<typeof settleReceipt>[3], Parameters<typeof settleReceipt>[4]]
  > => {
    try {
      if (kind === "receipt") {
        const outcome = await importToastReceipt(
          db,
          {
            userId: receipt.userId,
            ledgerPartyId: receipt.ledgerPartyId,
            externalKey: receipt.externalKey,
            sender: receipt.sender,
            receivedAt: receipt.receivedAt.toISOString(),
            content,
            existingRefs: receipt.entityRefsJson,
          },
          deps,
        );
        return [
          outcome,
          { domain: "receipt", parserStage: outcome.parserStage },
        ];
      }
      if (kind === "shipment") {
        const parse = parseSmsShipment({
          content,
          receivedAt: receipt.receivedAt.toISOString(),
        });
        const outcome = parse
          ? await recordSmsShipment(
              db,
              {
                userId: receipt.userId,
                externalKey: receipt.externalKey,
                sender: receipt.sender,
                receivedAt: receipt.receivedAt.toISOString(),
                content,
              },
              parse,
              deps,
              now,
            )
          : await shipmentByModel(db, receipt, content, deps, now);
        return [
          outcome,
          {
            domain: outcome.status === "ignored" ? null : "shipment",
            parserStage: parse ? "deterministic" : "llm",
          },
        ];
      }
      return [
        { status: "ignored", summary: "No delivery or receipt cue." },
        { domain: null, parserStage: null },
      ];
    } catch (error) {
      log.warn("message intake failed", {
        receiptId,
        error: getErrorMessage(error),
      });
      return [
        {
          status: "failed",
          error: getErrorMessage(error).slice(0, 1000),
          summary: "Message intake failed.",
        },
        {
          domain: kind === "receipt" ? "receipt" : "shipment",
          parserStage: null,
        },
      ];
    }
  };

  const [outcome, stage] = await prepareSettlement();
  return settleReceipt(db, receipt, content, outcome, stage, now);
}

/** Hand a queued receipt to the worker; without a queue (local dev) it runs now. */
export async function dispatchMessageIntake(
  db: Database,
  receiptId: string,
  deps: MessageIntakeDeps = {},
) {
  const queued = await (deps.enqueue ?? enqueueBackgroundJob)({
    version: 4,
    kind: "message_intake_process",
    receiptId,
  });
  return queued ? null : processMessageIntakeJob(db, receiptId, deps);
}

/** Re-queue a failed or unmatched receipt from its retained text. */
export async function retryMessageIntake(
  db: Database,
  receiptId: string,
  deps: MessageIntakeDeps = {},
): Promise<RetryMessageIntakeOut> {
  const receipt = await readReceipt(db, receiptId);
  if (!receipt)
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      "No such message intake receipt.",
    );
  if (
    (receipt.status !== "failed" && receipt.status !== "unmatched") ||
    !receipt.retainedSnippet
  )
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      "Only a failed or unmatched receipt with its retained text can be retried.",
    );
  await updateReceipt(db, receipt.id, {
    status: "queued",
    pendingContent: receipt.retainedSnippet,
    retainedSnippet: null,
    error: null,
    completedAt: null,
  });
  const settled = await dispatchMessageIntake(db, receipt.id, deps);
  return { receiptId: receipt.id, status: settled?.status ?? "queued" };
}
